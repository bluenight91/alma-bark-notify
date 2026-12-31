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
import { createCipheriv, randomBytes } from 'node:crypto';

const PORT = process.env.ALMA_PORT || '23001';
const BASE = `http://127.0.0.1:${PORT}`;

/** 全局兜底值：manifest 的 configuration 不会自动落到 settings，所以代码里再给一份。 */
const DEFAULTS = {
    enabled: true,
    server: 'https://api.day.app',
    deviceKey: '',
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
    // ── 推送加密（Bark 官方「推送加密」）────────────────────────────────────
    encryptEnabled: false,
    encryptAlgorithm: 'AES256',
    encryptMode: 'CBC',
    encryptPadding: 'pkcs7',
    encryptKey: '',
    encryptIv: '',
} as const;

type PushKind = 'reply' | 'question' | 'approval';

type EncAlgorithm = 'AES128' | 'AES192' | 'AES256';
type EncMode = 'CBC' | 'ECB' | 'GCM';
type EncPadding = 'pkcs7' | 'noPadding';

interface EncryptionConfig {
    algorithm: EncAlgorithm;
    mode: EncMode;
    padding: EncPadding;
    key: string;
    iv: string;
}

/** Bark App 里「推送加密」的算法/模式 → 密钥长度（字符数）与 IV 长度。 */
const KEY_LENGTH: Record<EncAlgorithm, number> = { AES128: 16, AES192: 24, AES256: 32 };
const IV_LENGTH: Record<EncMode, number> = { CBC: 16, ECB: 0, GCM: 12 };

/**
 * 按 Bark 官方「推送加密」协议加密一份推送 JSON。
 * 返回 { ciphertext, iv }，其中 ciphertext 是 base64。
 *   - CBC / ECB：PKCS#7 填充（或 noPadding）
 *   - GCM：密文与 16 字节 authTag 拼接后 base64（与官方 Node 示例一致）
 *
 * IV：Bark App 解密时以请求里带的 iv 为准（CiphertextProcessor: `if let iv { fields.iv = iv }`），
 * 所以留空时每次随机生成一个，既不用和 App 里保存的 IV 对齐，也更安全。
 */
export function encryptPush(json: string, cfg: EncryptionConfig): { ciphertext: string; iv: string } {
    const bits = cfg.algorithm.slice(3); // 128 / 192 / 256
    const mode = cfg.mode.toLowerCase();
    const keyBuf = Buffer.from(cfg.key, 'utf8');
    const ivLen = IV_LENGTH[cfg.mode];
    // ECB 不用 IV；其余模式优先用配置里的固定 IV，留空则随机生成
    const iv = cfg.mode === 'ECB' ? '' : (cfg.iv || randomBytes(ivLen).toString('hex').slice(0, ivLen));
    const ivBuf = cfg.mode === 'ECB' ? null : Buffer.from(iv, 'utf8');

    if (cfg.mode === 'GCM') {
        const cipher = createCipheriv(`aes-${bits}-gcm`, keyBuf, ivBuf!, { authTagLength: 16 });
        const encrypted = Buffer.concat([cipher.update(json, 'utf8'), cipher.final()]);
        const tag = cipher.getAuthTag();
        return { ciphertext: Buffer.concat([encrypted, tag]).toString('base64'), iv };
    }

    const cipher = createCipheriv(`aes-${bits}-${mode}`, keyBuf, ivBuf, {
        // Node 的 autoPadding=false 即「不填充」
        ...(cfg.padding === 'noPadding' ? { autoPadding: false } : {}),
    } as any);
    const encrypted = Buffer.concat([cipher.update(json, 'utf8'), cipher.final()]);
    return { ciphertext: encrypted.toString('base64'), iv };
}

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

    // Device Key：设置面板里的值（明文覆盖）> 加密存储（推荐，storage.secrets）。
    async function getKey(): Promise<string> {
        const fromSettings = String(settings.get<string>('barkNotify.deviceKey', '') ?? '').trim();
        if (fromSettings) return fromSettings;
        return ((await storage.secrets.get('barkKey')) || '').trim();
    }

    // 命令只写加密存储，不再把 key 写进明文设置。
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

    // ── 推送加密配置 ────────────────────────────────────────────────────────
    // 全部可在设置面板改（encryptKey / encryptIv 为空时回退到旧版 secret 里的值）。
    async function getEncryption(): Promise<EncryptionConfig | null> {
        if (!setting<boolean>('encryptEnabled')) return null;
        const algorithm = (str('encryptAlgorithm') || DEFAULTS.encryptAlgorithm).toUpperCase() as EncAlgorithm;
        const mode = (str('encryptMode') || DEFAULTS.encryptMode).toUpperCase() as EncMode;
        const padding = (str('encryptPadding') || DEFAULTS.encryptPadding) as EncPadding;
        const key =
            String(settings.get<string>('barkNotify.encryptKey', '') ?? '').trim() ||
            ((await storage.secrets.get('barkEncryptKey')) || '').trim();
        const iv =
            String(settings.get<string>('barkNotify.encryptIv', '') ?? '').trim() ||
            ((await storage.secrets.get('barkEncryptIv')) || '').trim();

        if (!KEY_LENGTH[algorithm] || !(mode in IV_LENGTH) || !['pkcs7', 'noPadding'].includes(padding)) {
            logger.warn(`Bark 加密配置无效（algorithm=${algorithm} mode=${mode} padding=${padding}），回退明文推送`);
            return null;
        }
        if (!key) {
            logger.warn('Bark 加密已开启但未填写 Key，回退明文推送');
            return null;
        }
        if (key.length !== KEY_LENGTH[algorithm]) {
            logger.warn(`Bark 加密 Key 长度不对：${algorithm} 需要 ${KEY_LENGTH[algorithm]} 位，当前 ${key.length} 位，回退明文推送`);
            return null;
        }
        if (mode !== 'ECB' && iv && iv.length !== IV_LENGTH[mode]) {
            logger.warn(`Bark 加密 IV 长度不对：${mode} 需要 ${IV_LENGTH[mode]} 位，当前 ${iv.length} 位，回退明文推送`);
            return null;
        }
        // IV 留空 → encryptPush 每次随机生成（App 端以请求里的 iv 为准）
        return { algorithm, mode, padding, key, iv: mode === 'ECB' ? '' : iv };
    }

    // 命令只写加密存储；设置面板里的 encryptKey / encryptIv 是明文覆盖项。
    async function saveEncryption(cfg: {
        algorithm?: string;
        mode?: string;
        padding?: string;
        key?: string;
        iv?: string;
    }) {
        if (cfg.algorithm !== undefined) await settings.update('barkNotify.encryptAlgorithm', cfg.algorithm);
        if (cfg.mode !== undefined) await settings.update('barkNotify.encryptMode', cfg.mode);
        if (cfg.padding !== undefined) await settings.update('barkNotify.encryptPadding', cfg.padding);
        if (cfg.key !== undefined) await storage.secrets.set('barkEncryptKey', String(cfg.key).trim());
        if (cfg.iv !== undefined) await storage.secrets.set('barkEncryptIv', String(cfg.iv).trim());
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
        // 明文内容（加密时这份 JSON 整体加密进 ciphertext；明文时直接发送）
        const content: Record<string, unknown> = {
            title: title || 'Alma',
            body: body || '',
        };
        const group = str('group');
        if (group) content.group = group;
        if (level) content.level = level;
        const sound = str('sound');
        if (sound) content.sound = sound;
        const icon = str('icon');
        if (icon) content.icon = icon;
        if (threadId) {
            const url = render(str('urlTemplate'), { threadId, thread: threadId });
            if (url) content.url = url;
        }

        const enc = await getEncryption();
        let bodyJson: string;
        if (enc) {
            try {
                const { ciphertext, iv } = encryptPush(JSON.stringify(content), enc);
                // device_key 必须留在外层：服务端靠它查设备 token，密文里不需要
                bodyJson = JSON.stringify({ device_key: key, ciphertext, iv });
            } catch (err) {
                logger.warn('Bark 加密失败，回退明文推送:', err instanceof Error ? err.message : String(err));
                bodyJson = JSON.stringify({ device_key: key, ...content });
            }
        } else {
            bodyJson = JSON.stringify({ device_key: key, ...content });
        }

        try {
            const res = await fetch(`${server}/push`, {
                method: 'POST',
                headers: { 'content-type': 'application/json; charset=utf-8' },
                body: bodyJson,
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

    // 把设置面板里明文填写的 key / iv 搬进加密存储，并把面板字段清空。
    // 面板里留空 → 运行时用 secret 里的值；这样 key 不再留在明文设置里。
    const cmdMigrate = commands.register('barkNotify.migrateSecrets', {
        title: 'Bark: 把面板里的 Key 搬进加密存储',
        handler: async () => {
            const moved: string[] = [];
            const pairs: Array<[string, string]> = [
                ['barkNotify.deviceKey', 'barkKey'],
                ['barkNotify.encryptKey', 'barkEncryptKey'],
                ['barkNotify.encryptIv', 'barkEncryptIv'],
            ];
            for (const [settingKey, secretKey] of pairs) {
                const v = String(settings.get<string>(settingKey, '') ?? '').trim();
                if (!v) continue;
                await storage.secrets.set(secretKey, v);
                await settings.update(settingKey, '');
                moved.push(secretKey);
            }
            if (moved.length === 0) {
                ui.showNotification('设置面板里没有可搬的 Key（可能已经在加密存储里了）', { type: 'info' });
                return { ok: true, moved: [] };
            }
            ui.showNotification(`已搬进加密存储并清空面板字段：${moved.join(', ')}`, { type: 'success' });
            return { ok: true, moved };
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

    // 推送加密：交互式设置算法/模式/填充 + key/iv（key 与 iv 存加密 secret）
    // 也可非交互调用：args = [algorithm, mode, padding, key, iv]
    const cmdEncryption = commands.register('barkNotify.encryption', {
        title: 'Bark: 设置推送加密',
        handler: async (a0?: unknown, a1?: unknown, a2?: unknown, a3?: unknown, a4?: unknown) => {
            // 非交互清除：args = ['clear'] → 删掉已存的 Key/IV 并关闭加密
            if (String(a0 ?? '').toLowerCase() === 'clear') {
                await storage.secrets.delete('barkEncryptKey');
                await storage.secrets.delete('barkEncryptIv');
                try {
                    await settings.update('barkNotify.encryptEnabled', false);
                } catch {
                    /* ignore */
                }
                return { ok: true, cleared: true };
            }
            if (a0 !== undefined) {
                const alg = String(a0).toUpperCase() as EncAlgorithm;
                const md = String(a1 ?? 'CBC').toUpperCase() as EncMode;
                const pd = String(a2 ?? 'pkcs7') === 'noPadding' ? 'noPadding' : 'pkcs7';
                const k = String(a3 ?? '').trim();
                const i = String(a4 ?? '').trim();
                if (!KEY_LENGTH[alg]) return { ok: false, error: `未知算法: ${alg}` };
                if (!(md in IV_LENGTH)) return { ok: false, error: `未知模式: ${md}` };
                if (k.length !== KEY_LENGTH[alg]) {
                    return { ok: false, error: `${alg} 需要 ${KEY_LENGTH[alg]} 位 Key，当前 ${k.length} 位` };
                }
                // IV 可留空：留空则每次推送随机生成（App 端以请求里的 iv 为准）
                if (md !== 'ECB' && i && i.length !== IV_LENGTH[md]) {
                    return { ok: false, error: `${md} 需要 ${IV_LENGTH[md]} 位 IV，当前 ${i.length} 位` };
                }
                await saveEncryption({ algorithm: alg, mode: md, padding: pd, key: k, iv: i });
                try {
                    await settings.update('barkNotify.encryptEnabled', true);
                } catch {
                    /* settings:write 未授予时保持原开关 */
                }
                return { ok: true, algorithm: alg, mode: md, padding: pd };
            }

            const algorithm = await ui.showQuickPick(
                [
                    { label: 'AES256（推荐，32 位 Key）', value: 'AES256' },
                    { label: 'AES192（24 位 Key）', value: 'AES192' },
                    { label: 'AES128（16 位 Key）', value: 'AES128' },
                ],
                { title: '加密算法（需与 Bark App 里的设置一致）' },
            );
            if (algorithm === undefined) return { cancelled: true };

            const mode = await ui.showQuickPick(
                [
                    { label: 'CBC（16 位 IV，最常用）', value: 'CBC' },
                    { label: 'GCM（12 位 IV）', value: 'GCM' },
                    { label: 'ECB（无 IV）', value: 'ECB' },
                ],
                { title: '加密模式（需与 Bark App 里的设置一致）' },
            );
            if (mode === undefined) return { cancelled: true };

            const padding = await ui.showQuickPick(
                [
                    { label: 'pkcs7（默认）', value: 'pkcs7' },
                    { label: 'noPadding', value: 'noPadding' },
                ],
                { title: '填充方式（需与 Bark App 里的设置一致）' },
            );
            if (padding === undefined) return { cancelled: true };
            const pad = String(padding) === 'noPadding' ? 'noPadding' : 'pkcs7';

            const key = await ui.showInputBox({
                title: `加密 Key（${KEY_LENGTH[algorithm as EncAlgorithm] ?? '?'} 位）`,
                prompt: 'Bark App → 推送加密 → 加密设置里填写的 KEY，必须完全一致',
                value: (await storage.secrets.get('barkEncryptKey')) || '',
                password: true,
            });
            if (key === undefined) return { cancelled: true };

            const ivLen = IV_LENGTH[mode as EncMode] ?? 0;
            let iv = '';
            if (ivLen > 0) {
                const got = await ui.showInputBox({
                    title: `加密 IV（${ivLen} 位，可留空）`,
                    prompt: `留空则每次推送随机生成（推荐）；要固定就填 ${ivLen} 位 IV`,
                    value: (await storage.secrets.get('barkEncryptIv')) || '',
                    password: true,
                });
                if (got === undefined) return { cancelled: true };
                iv = got;
            }

            const k = String(key).trim();
            const i = String(iv).trim();
            const needKey = KEY_LENGTH[algorithm as EncAlgorithm];
            if (needKey && k.length !== needKey) {
                ui.showWarning(`Key 长度不对：${algorithm} 需要 ${needKey} 位，你填了 ${k.length} 位`);
                return { ok: false };
            }
            if (ivLen > 0 && i && i.length !== ivLen) {
                ui.showWarning(`IV 长度不对：${mode} 需要 ${ivLen} 位，你填了 ${i.length} 位`);
                return { ok: false };
            }

            await saveEncryption({
                algorithm: String(algorithm),
                mode: String(mode),
                padding: pad,
                key: k,
                iv: i,
            });
            try {
                await settings.update('barkNotify.encryptEnabled', true);
            } catch {
                /* settings:write 未授予时保持原开关 */
            }
            ui.showNotification('Bark 推送加密已开启并保存', { type: 'success' });
            return { ok: true, algorithm, mode, padding: pad };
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
            cmdMigrate?.dispose?.();
            cmdEncryption?.dispose?.();
        },
    };
}
