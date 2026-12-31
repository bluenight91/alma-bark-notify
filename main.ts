/**
 * Bark 手机通知 — 把 Alma 的状态通过 Bark 推到 iPhone。
 *
 *   - 回复完成      chat.message.didReceive
 *   - 待回答问题    GET /api/handoff/user-questions
 *   - 待审批的工具  GET /api/handoff/tool-approvals
 *
 * 为什么需要它：自建 Alma relay 没有官方 APNs 签名密钥，没法给官方 iOS App
 * 发系统推送。Bark 是一条独立的通知通道，绕开 relay 与 APNs。
 *
 * 所有文案、阈值、开关都在 Settings → Plugins → Bark 手机通知 里配置，
 * 设备密钥存在插件自己的加密 secret 存储里。
 */

import { execSync } from 'node:child_process';

const PORT = process.env.ALMA_PORT || '23001';
const BASE = `http://127.0.0.1:${PORT}`;

/** 全局兜底值：manifest 的 configuration 不会自动落到 settings，所以代码里再给一份。 */
const DEFAULTS = {
    enabled: true,
    server: 'https://api.day.app',
    group: 'Alma',
    icon: '',
    sound: '',
    levelReply: 'active',
    levelUrgent: 'timeSensitive',
    urlTemplate: 'alma://thread/{threadId}',
    notifyReplies: true,
    notifyQuestions: true,
    notifyApprovals: true,
    onlyWhenAway: true,
    idleSeconds: 60,
    phoneRecentSeconds: 120,
    phoneSendWindowSeconds: 20,
    turnTtlMinutes: 60,
    pollSeconds: 3,
    previewLength: 140,
    replyTitle: '{thread}',
    replyBody: '{content}',
    questionTitle: '{thread}',
    questionBody: '{header} — {question}',
    approvalTitle: '{thread}',
    approvalBody: '{title} — {message}',
    testTitle: 'Alma 测试推送',
    testBody: '如果你收到这条，说明 Bark 通道已通。',
} as const;

type PushKind = 'reply' | 'question' | 'approval';

export async function activate(context: any) {
    const { logger, storage, settings, commands, ui, events, chat } = context;

    const setting = <T>(key: keyof typeof DEFAULTS, fallback?: T): T => {
        const v = settings.get(`barkNotify.${key}`, undefined as unknown as T);
        return (v === undefined || v === null ? (fallback !== undefined ? fallback : DEFAULTS[key]) : v) as T;
    };
    const num = (key: keyof typeof DEFAULTS): number => {
        const v = Number(setting(key));
        return Number.isFinite(v) ? v : Number(DEFAULTS[key]);
    };
    const str = (key: keyof typeof DEFAULTS): string => String(setting(key) ?? '').trim();

    // ── 配置 ────────────────────────────────────────────────────────────────
    // 服务器地址：设置面板里的值 > 旧版本写在 secret 里的值 > 官方默认。
    async function getServer(): Promise<string> {
        const fromSettings = String(settings.get<string>('barkNotify.server', '') ?? '').trim();
        if (fromSettings) return fromSettings.replace(/\/+$/, '');
        const legacy = ((await storage.secrets.get('barkServer')) || '').trim();
        if (legacy) return legacy.replace(/\/+$/, '');
        return DEFAULTS.server;
    }

    async function getKey(): Promise<string> {
        return ((await storage.secrets.get('barkKey')) || '').trim();
    }

    async function saveKey(key: string) {
        await storage.secrets.set('barkKey', key.trim());
    }

    async function saveServer(server: string) {
        await storage.secrets.set('barkServer', server.trim().replace(/\/+$/, ''));
        try {
            await settings.update('barkNotify.server', server.trim().replace(/\/+$/, ''));
        } catch {
            /* settings:write 未授予时只写 secret */
        }
    }

    // ── 模板 ────────────────────────────────────────────────────────────────
    function render(template: string, vars: Record<string, string | number | undefined>): string {
        const out = String(template || '').replace(/\{(\w+)\}/g, (_m, k) => {
            const v = vars[k];
            return v === undefined || v === null ? '' : String(v);
        });
        // 空变量留下的多余分隔符与空白收拾干净
        return out
            .replace(/[ \t]{2,}/g, ' ')
            .replace(/^[\s—–\-:：|·]+/, '')
            .replace(/[\s—–\-:：|·]+$/, '')
            .trim();
    }

    // ── 「该不该推」判断 ────────────────────────────────────────────────────
    let idleCache: { at: number; seconds: number } | null = null;

    function idleSeconds(): number {
        const now = Date.now();
        if (idleCache && now - idleCache.at < 2000) return idleCache.seconds;
        let seconds = 0;
        try {
            // macOS 的 HID 闲置时间（纳秒）。非 macOS 拿不到时返回 0（视为在用）。
            const out = execSync("ioreg -c IOHIDSystem | awk '/HIDIdleTime/ {print $NF; exit}'", {
                timeout: 1500,
                encoding: 'utf8',
            }).trim();
            const ns = Number(out);
            if (Number.isFinite(ns)) seconds = Math.floor(ns / 1e9);
        } catch {
            seconds = 0;
        }
        idleCache = { at: now, seconds };
        return seconds;
    }

    let phoneCache: { at: number; lastSeenAt: number; connectedNow: boolean } | null = null;

    async function phoneStatus(): Promise<{ lastSeenAt: number; connectedNow: boolean }> {
        const now = Date.now();
        if (phoneCache && now - phoneCache.at < 3000) return phoneCache;
        let lastSeenAt = 0;
        let connectedNow = false;
        try {
            const res = await fetch(`${BASE}/api/mobile-relay/status`, { signal: AbortSignal.timeout(1500) });
            if (res.ok) {
                const d: any = await res.json();
                const phones = d?.phones;
                lastSeenAt = Number(phones?.lastSeenAt ?? 0);
                connectedNow = !!phones?.connectedNow;
            }
        } catch {
            /* 本地接口暂时不可用 */
        }
        phoneCache = { at: now, lastSeenAt, connectedNow };
        return phoneCache;
    }

    // 手机发起的一轮：willSend 时手机刚有请求 → 记下这个 thread，
    // 这一轮结束（回复完成 / 提问）时即使人回到电脑前也推。
    const phoneTurns = new Map<string, number>();

    async function shouldPush(threadId?: string): Promise<boolean> {
        if (!setting<boolean>('enabled')) return false;
        if (!setting<boolean>('onlyWhenAway')) return true;

        if (threadId && phoneTurns.has(threadId)) {
            const at = phoneTurns.get(threadId)!;
            if (Date.now() - at < num('turnTtlMinutes') * 60_000) return true;
            phoneTurns.delete(threadId);
        }

        if (idleSeconds() >= num('idleSeconds')) return true;

        const p = await phoneStatus();
        const recentMs = num('phoneRecentSeconds') * 1000;
        return p.connectedNow || (p.lastSeenAt > 0 && Date.now() - p.lastSeenAt < recentMs);
    }

    const subWillSend = events.on('chat.message.willSend', async (input: any) => {
        const threadId = String(input?.threadId || '');
        if (!threadId) return;
        const p = await phoneStatus();
        const now = Date.now();
        if (p.lastSeenAt > 0 && now - p.lastSeenAt < num('phoneSendWindowSeconds') * 1000) {
            phoneTurns.set(threadId, now);
        }
    });

    // ── 发送 ────────────────────────────────────────────────────────────────
    async function push(kind: PushKind, title: string, body: string, threadId?: string): Promise<boolean> {
        const server = await getServer();
        const key = await getKey();
        if (!server || !key) {
            logger.warn('Bark 未配置：请运行「Bark: 设置服务器与设备 Key」');
            return false;
        }
        const level = kind === 'reply' ? str('levelReply') : str('levelUrgent');
        const payload: Record<string, unknown> = {
            device_key: key,
            title: title || 'Alma',
            body: body || '',
        };
        const group = str('group');
        if (group) payload.group = group;
        if (level) payload.level = level;
        const sound = str('sound');
        if (sound) payload.sound = sound;
        const icon = str('icon');
        if (icon) payload.icon = icon;
        if (threadId) {
            const url = render(str('urlTemplate'), { threadId, thread: threadId });
            if (url) payload.url = url;
        }
        try {
            const res = await fetch(`${server}/push`, {
                method: 'POST',
                headers: { 'content-type': 'application/json; charset=utf-8' },
                body: JSON.stringify(payload),
                signal: AbortSignal.timeout(8000),
            });
            if (!res.ok) {
                logger.warn(`Bark 推送失败: HTTP ${res.status}`);
                return false;
            }
            return true;
        } catch (err) {
            logger.warn('Bark 推送出错:', err instanceof Error ? err.message : String(err));
            return false;
        }
    }

    // ── 线程标题 ────────────────────────────────────────────────────────────
    async function threadTitle(threadId: string): Promise<string> {
        try {
            const t = await chat.getThread(threadId);
            return (t?.title || '').trim() || 'Alma';
        } catch {
            return 'Alma';
        }
    }

    function replyPreview(content: string): string {
        const raw = String(content || '');
        const m = raw.match(/<alma_notification>([\s\S]*?)<\/alma_notification>/);
        const text = (m ? m[1] : raw)
            .replace(/<think>[\s\S]*?<\/think>/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        const max = num('previewLength');
        return text.length > max ? text.slice(0, max).trimEnd() + '…' : text;
    }

    // ── 回复完成 ────────────────────────────────────────────────────────────
    const subDidReceive = events.on('chat.message.didReceive', async (input: any) => {
        if (!setting<boolean>('notifyReplies')) return;
        const threadId: string = input?.threadId || '';
        if (!(await shouldPush(threadId))) return;
        phoneTurns.delete(threadId);

        const content = replyPreview(input?.response?.content || '');
        if (!content) return;

        const thread = await threadTitle(threadId);
        const vars = {
            content,
            thread,
            threadId,
            model: String(input?.model || ''),
            provider: String(input?.providerId || ''),
        };
        const title = render(str('replyTitle'), vars) || thread;
        const body = render(str('replyBody'), vars);
        if (!body) return;

        const ok = await push('reply', title, body, threadId);
        if (ok) logger.info(`回复完成已推送: ${threadId}`);
    });

    // ── 待回答问题 / 待审批 ─────────────────────────────────────────────────
    const seenQuestions = new Set<string>();
    const seenApprovals = new Set<string>();
    let firstPoll = true;

    async function pollQuestions(skipPush: boolean) {
        const res = await fetch(`${BASE}/api/handoff/user-questions`, { signal: AbortSignal.timeout(2000) });
        if (!res.ok) return;
        const list: any[] = await res.json();
        const current = new Set<string>();
        for (const q of Array.isArray(list) ? list : []) {
            const id = String(q?.requestId || '');
            if (!id) continue;
            current.add(id);
            if (seenQuestions.has(id)) continue;
            seenQuestions.add(id);
            if (skipPush) continue;

            const threadId = String(q?.threadId || '');
            if (!(await shouldPush(threadId))) continue;

            const first = q?.questions?.[0] || {};
            const thread = await threadTitle(threadId);
            const vars = {
                header: String(first?.header || '').trim(),
                question: String(first?.question || '').trim(),
                count: Array.isArray(q?.questions) ? q.questions.length : 1,
                thread,
                threadId,
            };
            const title = render(str('questionTitle'), vars) || thread;
            const body = render(str('questionBody'), vars) || '有一个问题等你回答';
            await push('question', title, body, threadId || undefined);
        }
        for (const id of [...seenQuestions]) if (!current.has(id)) seenQuestions.delete(id);
    }

    async function pollApprovals(skipPush: boolean) {
        const res = await fetch(`${BASE}/api/handoff/tool-approvals`, { signal: AbortSignal.timeout(2000) });
        if (!res.ok) return;
        const list: any[] = await res.json();
        const current = new Set<string>();
        for (const a of Array.isArray(list) ? list : []) {
            const id = String(a?.requestId || '');
            if (!id) continue;
            current.add(id);
            if (seenApprovals.has(id)) continue;
            seenApprovals.add(id);
            if (skipPush) continue;

            const threadId = String(a?.threadId || '');
            if (!(await shouldPush(threadId))) continue;

            const thread = await threadTitle(threadId);
            const vars = {
                title: String(a?.title || '').trim(),
                message: String(a?.message || '').trim(),
                thread,
                threadId,
            };
            const title = render(str('approvalTitle'), vars) || thread;
            const body = render(str('approvalBody'), vars) || '有一个操作等你批准';
            await push('approval', title, body, threadId || undefined);
        }
        for (const id of [...seenApprovals]) if (!current.has(id)) seenApprovals.delete(id);
    }

    async function pollOnce() {
        const skipPush = firstPoll;
        firstPoll = false;

        if (setting<boolean>('notifyQuestions')) {
            try {
                await pollQuestions(skipPush);
            } catch {
                /* 本地接口暂时不可用，下次再试 */
            }
        }
        if (setting<boolean>('notifyApprovals')) {
            try {
                await pollApprovals(skipPush);
            } catch {
                /* 同上 */
            }
        }
    }

    let timer = setInterval(() => void pollOnce(), num('pollSeconds') * 1000);
    void pollOnce();

    // 轮询间隔改了要重建定时器
    const subSettings = settings.onDidChange((e: any) => {
        if (e?.key !== 'barkNotify.pollSeconds') return;
        clearInterval(timer);
        timer = setInterval(() => void pollOnce(), Math.max(1, num('pollSeconds')) * 1000);
    });

    // ── 命令 ────────────────────────────────────────────────────────────────
    const cmdSetup = commands.register('barkNotify.setup', {
        title: 'Bark: 设置服务器与设备 Key',
        handler: async () => {
            const server = await ui.showInputBox({
                title: 'Bark 服务器地址',
                prompt: '官方 https://api.day.app，或你自己的 https://bark.example.com',
                value: (await getServer()) || DEFAULTS.server,
            });
            if (server === undefined) return { cancelled: true };
            const key = await ui.showInputBox({
                title: 'Bark Device Key',
                prompt: 'Bark App 里显示的 device key',
                value: await getKey(),
                password: true,
            });
            if (key === undefined) return { cancelled: true };
            if (!server.trim() || !key.trim()) {
                ui.showWarning('服务器地址和 Device Key 都不能为空');
                return { ok: false };
            }
            await saveServer(server);
            await saveKey(key);
            ui.showNotification('Bark 配置已保存', { type: 'success' });
            return { ok: true, server: server.trim() };
        },
    });

    // 非交互式：args = [server, key]，方便脚本/命令行写入。
    const cmdConfigure = commands.register('barkNotify.configure', {
        title: 'Bark: 直接写入服务器与 Key',
        handler: async (server?: unknown, key?: unknown) => {
            const s = String(server ?? '').trim();
            const k = String(key ?? '').trim();
            if (!s || !k) return { ok: false, error: 'server 和 key 都不能为空' };
            await saveServer(s);
            await saveKey(k);
            return { ok: true, server: s.replace(/\/+$/, '') };
        },
    });

    const cmdTest = commands.register('barkNotify.test', {
        title: 'Bark: 发送测试推送',
        handler: async () => {
            const ok = await push('reply', str('testTitle') || DEFAULTS.testTitle, str('testBody') || DEFAULTS.testBody);
            ui.showNotification(ok ? '测试推送已发出' : '测试推送失败，检查配置', {
                type: ok ? 'success' : 'warning',
            });
            return { ok };
        },
    });

    logger.info('Bark 通知插件已启动');

    return {
        dispose() {
            clearInterval(timer);
            subSettings?.dispose?.();
            subWillSend?.dispose?.();
            subDidReceive?.dispose?.();
            cmdSetup?.dispose?.();
            cmdConfigure?.dispose?.();
            cmdTest?.dispose?.();
        },
    };
}
