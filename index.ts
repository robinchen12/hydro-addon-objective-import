import { execFile } from 'child_process';
import { promises as fsp } from 'fs';
import {
    Context, CreateError, FileLimitExceededError, Handler, Logger, PERM, PRIV, ProblemModel, SettingModel,
    StorageModel, SystemModel, Types, UserFacingError, UserModel, param,
} from 'hydrooj';

const logger = new Logger('objective-import');

// ---- 默认值 ----
// 建题用的端点/模型在下面 resolveImportChannels() 里按通道写死，
// 凭据统一从「系统设置 → AI助手设置」读
const AI_TIMEOUT_MS = 150000;          // 单次转换最多等 150 秒
const MAX_INPUT_CHARS = 60000;         // 送进模型的原文上限，超了截断
const AI_CANNOT_READ = '无法访问';      // 模型读不到文件时约定的回复

/**
 * 面向用户的报错类型。
 * 注意：Hydro 自带的 ValidationError 会把参数当成「字段名」，
 * 渲染出来是 "Field xxx validation failed."，不适合直接当提示语用，
 * 所以这里自定义一个 UserFacingError，{0} 就是我们要显示的完整提示。
 */
const ImportError = CreateError('ObjectiveImportError', UserFacingError, function (this: any) {
    // 直接把参数当最终文案返回：这样 e.message 也能拿到真正的错误原因。
    // （之前用 '{0}' 模板，后端日志里只会打出 "{0}"，排查时等于没有信息）
    return String((this.params && this.params[0]) || '客观题导入失败');
});

/**
 * 提示词格式：**题面 Markdown + ===ANSWERS=== 答案块**（两部分），不再强制 JSON。
 *
 * 为什么改：实测网页版模型对这种格式的服从度差别很大——
 *   - DeepSeek 指令跟随好，JSON 也能一次给全；
 *   - 通义千问（无需登录、更稳）**死活不肯输出 JSON**，它会把转换好的题面直接摊平输出，
 *     甚至反问「需要我继续补充标准答案吗」，于是 JSON 解析必然失败。
 * 换成「题面 + 分隔行 + 答案列表」这种自然格式后两边都能用；
 * 解析器里也保留了 JSON 分支，模型主动给 JSON 时照样吃。
 */
const SYSTEM_PROMPT = `你是信息学竞赛试卷结构化助手。把用户给的试卷转换成 HydroOJ 客观题格式，**严格按下面两部分输出**，不要输出其它内容。

【第一部分：题面 Markdown】
1. 题号从 1 开始连续编号，按试卷顺序，与原文题号保持一致。
2. 每道题写成：\`题号. 题干\`，紧接着**另起一行**写 \`{{ select(题号) }}\`，然后每个选项单独一行、以 \`- \` 开头。
3. 选项必须去掉 \`A.\` \`B.\` \`C.\` \`D.\` 前缀（选择题与判断题都一样）。
4. 判断题的选项固定写成两行：
- 正确
- 错误
5. 多选题与单选题写法相同，也用 \`{{ select(题号) }}\`。
6. 填空题用 \`{{ input(题号) }}\`，不要用 select。
7. 代码块必须用 \`\`\`cpplline-numbers，保留原有行号与缩进，不要删改代码。
8. 数学公式用 \`$...$\`（行内）或 \`$$...$$\`（独立行），禁止用 \\( \\) 或 \\[ \\]。
9. 图片保留原链接。
10. 题干、选项、代码一律照抄原文，不要改写、不要精简、**不要在题面里写答案解析**。
11. 没有选项的纯编程题：不生成 \`{{ select() }}\`，只保留题目描述与代码。
12. 大题标题（如「一、单项选择题」）可以保留为独立一行；阅读程序/完善程序的大题说明也保留，但不要给它们编号。

【原文可能有噪声】
- 输入可能是从 PDF / OCR / 网页里转出来的，可能出现行号错位、选项粘连、页眉页脚混入、公式符号丢失等情况。
- 这种情况下尽量结合上下文还原；**实在判断不了的题目直接跳过**，宁可少出几题，也不要编造题目或答案。
- 页眉页脚、页码、「第 X 页 共 Y 页」这类内容不要写进题面。

【第二部分：答案】
题面写完后，**另起一行**原样输出这一行（前后都不要加别的内容）：
===ANSWERS===
紧接着，**每行写一道题**，格式固定为：\`题号: 答案, 分值\`
- 单选题：\`1: C, 2\`
- 多选题：连写字母 \`2: AB, 3\`
- 判断题：正确写 A、错误写 B，如 \`3: A, 2\`
- 填空题：\`4: 答案文本, 2\`
- 分值优先从原题标注提取（如 \`(2分)\`）；原题没标就按试卷说明（如「每小题 2 分」）；都没有就写 2
- ===ANSWERS=== 之后必须把**每一道题**都列一行（哪怕答案为空）

【答案的红线，必须遵守】
- 你只能**抄录原文里明确给出的**标准答案/参考答案。
- **如果整份试卷只有试题、没有给标准答案，那么所有题目的答案一律留空**，写成 \`5: , 2\`。
- **严禁自己解题、严禁推测、严禁编造答案**——答案错了比空着更糟，空的老师补一下就行。
- 同理，题面里也不要写任何解析。

必须一次性输出完整两部分，**不要反问、不要询问是否需要继续、不要分步回答**。`;

/** 走「让模型自己读文件」这条路线时的额外提示词 */
function buildFilePrompt(url: string, filename: string) {
    return `${SYSTEM_PROMPT}

【试卷文件】
文件名：${filename}
下载地址：${url}

请先打开并完整读取上面这个文件（PDF 请逐页读全，包括后面几页），再按「题面 + ===ANSWERS=== 答案」两部分格式输出。
如果这个地址打不开、或者你读不到文件内容，就**只回复四个字**：${AI_CANNOT_READ}`;
}

// ============================================================
// 文本抽取
// ============================================================

/** 调 pdftotext 抽取 PDF 文本 */
function pdfToText(filepath: string): Promise<string> {
    const tryRun = (bin: string) => new Promise<string>((resolve, reject) => {
        execFile(
            bin,
            ['-layout', '-enc', 'UTF-8', filepath, '-'],
            { maxBuffer: 64 * 1024 * 1024, timeout: 90000 },
            (err, stdout) => (err ? reject(err) : resolve(stdout)),
        );
    });
    return tryRun('/usr/bin/pdftotext').catch((e) => {
        if ((e as any)?.code === 'ENOENT') return tryRun('pdftotext');
        throw e;
    });
}

/** 从上传的文件里抽纯文本 */
export async function extractText(filepath: string, filename: string): Promise<string> {
    const ext = (filename.split('.').pop() || '').toLowerCase();
    if (['md', 'markdown', 'txt', 'text'].includes(ext)) {
        return await fsp.readFile(filepath, 'utf-8');
    }
    if (ext === 'pdf') {
        try {
            return await pdfToText(filepath);
        } catch (e: any) {
            throw new ImportError(
                `PDF 文本抽取失败：${e?.message || e}。`
                + '若提示找不到 pdftotext，请先在服务器上执行 apt-get install -y poppler-utils。',
            );
        }
    }
    throw new ImportError(`不支持的文件类型 .${ext}，目前只支持 .pdf / .md / .txt`);
}

// ============================================================
// 调用 AI 做转换
// 建题固定走 DeepSeek 官方一条通道。
// 凭据统一在「系统设置 → AI助手设置」里填（和聊天助手共用一份），
// 这里不再单独配置端点/模型/Token。
// ============================================================

const DEEPSEEK_ENDPOINT = 'https://api.deepseek.com/chat/completions';
const DEEPSEEK_MODEL = 'deepseek-chat';

interface ImportChannel {
    label: string;
    endpoint: string;
    apiKey: string;
    model: string;
}

/** 建题通道：DeepSeek 官方 */
function resolveImportChannels(): ImportChannel[] {
    const channels: ImportChannel[] = [];
    const deepseekKey = String(SystemModel.get('ai_assistant.deepseekKey') || '').trim();
    if (deepseekKey) {
        channels.push({
            label: 'DeepSeek 官方', endpoint: DEEPSEEK_ENDPOINT, apiKey: deepseekKey, model: DEEPSEEK_MODEL,
        });
    }
    return channels;
}

/** 打一个通道：流式收集后返回完整文本 */
async function callModelOnce(channel: ImportChannel, userContent: string): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), AI_TIMEOUT_MS);
    let resp: any;
    try {
        resp = await fetch(channel.endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${channel.apiKey}` },
            body: JSON.stringify({
                model: channel.model,
                messages: [{ role: 'user', content: userContent }],
                temperature: 0.2,
                stream: true,
            }),
            signal: controller.signal,
        });
    } catch (e: any) {
        clearTimeout(timer);
        throw new ImportError(
            e?.name === 'AbortError'
                ? `AI 转换超时（超过 ${Math.round(AI_TIMEOUT_MS / 1000)} 秒），可以换更短的文档或稍后重试`
                : `调用 AI 接口失败：${e?.message || e}`,
        );
    }

    if (!resp.ok) {
        clearTimeout(timer);
        const detail = await resp.text().catch(() => '');
        throw new ImportError(`AI 接口返回 ${resp.status}${detail ? `：${detail.slice(0, 200)}` : ''}`);
    }

    let out = '';
    try {
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (true) {
            const { done, value } = await reader.read();   // eslint-disable-line no-await-in-loop
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let sep = buffer.indexOf('\n');
            while (sep >= 0) {
                const line = buffer.slice(0, sep).replace(/\r$/, '');
                buffer = buffer.slice(sep + 1);
                sep = buffer.indexOf('\n');
                if (!line || line.startsWith(':') || !line.startsWith('data:')) continue;
                const payload = line.slice(5).trim();
                if (!payload || payload === '[DONE]') continue;
                let chunk: any;
                try { chunk = JSON.parse(payload); } catch { continue; }
                if (chunk.error) {
                    throw new ImportError(
                        typeof chunk.error === 'string' ? chunk.error : (chunk.error.message || 'AI 返回错误'),
                    );
                }
                const piece = chunk.choices?.[0]?.delta?.content;
                if (piece) out += piece;
            }
        }
    } finally {
        clearTimeout(timer);
    }
    return out;
}

/** 建题：按通道顺序重试，全挂了才把每个通道的失败原因一起报出来 */
async function callModel(userContent: string): Promise<string> {
    const channels = resolveImportChannels();
    if (!channels.length) {
        throw new ImportError(
            '还没有可用的 AI 渠道：请在「系统设置 → AI助手设置」里填 DeepSeek 的 API Key',
        );
    }
    const failures: string[] = [];
    for (const channel of channels) {
        try {
            // eslint-disable-next-line no-await-in-loop
            const out = await callModelOnce(channel, userContent);
            if (out.trim()) {
                logger.info('AI 转换走的是 %s（模型 %s）', channel.label, channel.model);
                return out;
            }
            failures.push(`${channel.label}：返回了空内容`);
        } catch (e: any) {
            failures.push(`${channel.label}：${e?.message || e}`);
            logger.warn('渠道 %s 失败：%s', channel.label, e?.message || e);
        }
    }
    throw new ImportError(`所有 AI 渠道都失败了 —— ${failures.join('；')}`);
}

// ============================================================
// 结果清洗与解析
// ============================================================

/** 只对代码块之外的部分做规范化，避免误伤 C++ 代码里的括号 */
function normalizeContent(content: string): string {
    const parts = content.split(/(```[\s\S]*?```)/g);
    return parts.map((seg, i) => {
        if (i % 2 === 1) return seg;                       // 代码块原样保留
        let s = seg;
        s = s.replace(/\{\{\s*select\s*[（(]\s*([0-9]+)\s*[)）]\s*\}\}/g, '{{ select($1) }}');
        s = s.replace(/\{\{\s*input\s*[（(]\s*([0-9]+)\s*[)）]\s*\}\}/g, '{{ input($1) }}');
        s = s.replace(/\\\((.+?)\\\)/g, '$$$1$$');         // \( ... \)  ->  $...$
        s = s.replace(/\\\[([\s\S]+?)\\\]/g, '\n$$$$\n$1\n$$$$\n');  // \[ ... \] -> $$...$$
        return s;
    }).join('');
}

/** 把 JSON 分支的 answers 规范成 { 题号: [答案, 分值] } */
function normalizeJsonAnswers(answersIn: Record<string, any>): Record<string, any> {
    const answers: Record<string, any> = {};
    for (const [k, v] of Object.entries(answersIn || {})) {
        const key = String(k).trim();
        if (!key) continue;
        let ans: any = '';
        let score = 2;
        if (Array.isArray(v)) {
            ans = v[0] === undefined || v[0] === null ? '' : v[0];
            const s2 = Number(v[1]);
            if (Number.isFinite(s2) && s2 > 0) score = s2;
        } else {
            ans = v ?? '';
        }
        if (Array.isArray(ans)) ans = ans.map((x) => String(x).trim().toUpperCase()).filter(Boolean);
        else if (typeof ans === 'string') ans = ans.trim();
        answers[key] = [ans, score];
    }
    return answers;
}

/**
 * 解析 ===ANSWERS=== 后面的答案行，支持这些写法：
 *   1: C, 2      1：AB，3      3、A 2      4. B     5: 答案文本, 2
 */
function parseAnswerLines(text: string): Record<string, any> {
    const answers: Record<string, any> = {};
    for (const raw of String(text || '').replace(/\r/g, '').split('\n')) {
        const line = raw.trim().replace(/^[-*•]\s*/, '').trim();
        if (!line) continue;
        const m = line.match(/^(\d{1,3})\s*[:：.、)）]\s*([^\s,，;；]*)\s*(?:[,，;；]\s*([0-9]+(?:\.[0-9]+)?))?/);
        if (!m) continue;
        const key = m[1];
        let ans: any = String(m[2] || '').trim().toUpperCase();
        // 判断题的各种写法统一成 A / B
        if (/^(对|正确|是|T|TRUE|Y|YES|√)$/.test(ans)) ans = 'A';
        else if (/^(错|错误|否|F|FALSE|N|NO|×|X)$/.test(ans)) ans = 'B';
        else if (/^[A-Z]{2,}$/.test(ans)) ans = ans.split('');   // 多选：AB -> ['A','B']
        let score = m[3] ? Number(m[3]) : 2;
        if (!Number.isFinite(score) || score <= 0) score = 2;
        answers[key] = [ans, score];
    }
    return answers;
}

/** 从题面里数出题号（{{ select(N) }} / {{ input(N) }}），给没给答案的题补空 */
function collectQuestionKeys(content: string): string[] {
    const keys: string[] = [];
    const re = /\{\{\s*(?:select|input)\s*\(\s*([0-9]+)\s*\)\s*\}\}/g;
    let m = re.exec(content);
    while (m) {
        if (!keys.includes(m[1])) keys.push(m[1]);
        m = re.exec(content);
    }
    return keys.sort((a, b) => Number(a) - Number(b));
}

/**
 * 解析 AI 输出。两条路都吃：
 *   1) 模型主动给了 JSON（DeepSeek 这类指令跟随好的）→ 走 JSON 分支；
 *   2) 否则按「题面 Markdown + ===ANSWERS=== + 答案行」解析（通义千问实际就是这个形态）。
 * 答案缺失时不报错，改为把题面里的题号补成空答案（题面照样入库，答案留人工补），只打警告。
 */
export function parseAIOutput(raw: string) {
    const text = String(raw || '').replace(/\r\n?/g, '\n').trim();
    if (!text) throw new ImportError('AI 返回了空内容');

    // ---- 路线 1：JSON ----
    if (/^(?:```[a-zA-Z]*\s*)?\{/.test(text)) {
        const start = text.indexOf('{');
        const end = text.lastIndexOf('}');
        if (end > start) {
            try {
                const obj = JSON.parse(text.slice(start, end + 1));
                if (obj && typeof obj === 'object' && (obj.content || obj.answers)) {
                    const content = normalizeContent(String(obj.content || '').trim());
                    if (content) {
                        const answers = normalizeJsonAnswers(obj.answers || {});
                        if (!Object.keys(answers).length) {
                            for (const k of collectQuestionKeys(content)) answers[k] = ['', 2];
                        }
                        return { title: String(obj.title || '').trim() || 'AI 导入客观题', content, answers };
                    }
                }
            } catch {
                // 解析不了就当普通文本往下走
            }
        }
    }

    // ---- 路线 2：题面 + ===ANSWERS=== 答案块 ----
    const sep = text.search(/^[ \t]*=+\s*ANSWERS\s*=+[ \t]*$/im);
    let contentPart = sep >= 0 ? text.slice(0, sep) : text;
    const answersPart = sep >= 0 ? text.slice(sep).replace(/^[^\n]*\n?/, '') : '';

    contentPart = contentPart.replace(/^```[a-zA-Z]*\s*/, '').replace(/```\s*$/, '').trim();
    const content = normalizeContent(contentPart);
    if (!content) {
        throw new ImportError(`AI 没有返回可用的题面。原始输出片段：${text.slice(0, 300)}`);
    }

    let answers = parseAnswerLines(answersPart);
    if (!Object.keys(answers).length) {
        const keys = collectQuestionKeys(content);
        if (!keys.length) {
            throw new ImportError(`题面里没有识别到任何题目（没有 {{ select(N) }} 或 {{ input(N) }}）。原始输出片段：${text.slice(0, 300)}`);
        }
        answers = {};
        for (const k of keys) answers[k] = ['', 2];
        logger.warn('AI 没有给出答案，只导入了题面（%d 题），答案需要人工补', keys.length);
    }

    const heading = content.match(/^#{1,3}\s+(.+)$/m);
    const title = (heading ? heading[1] : '').trim() || 'AI 导入客观题';
    return { title, content, answers };
}

/**
 * 生成客观题的 YAML 配置文本（与站点上手工上传的 CSP 真题保持完全一致的格式）：
 *
 *   type: objective
 *   answers:
 *     '1':
 *       - B
 *       - 2
 *
 * 为什么必须是「YAML 字符串 + 写进 config.yaml 测试数据」这两个都要：
 *   - hydrooj 的 parseConfig（lib/testdataConfig.ts）返回的是**归一化后的 config**，
 *     只保留 count / time / memory / type 等字段，**answers 会被丢掉**；
 *   - 而判题机（hydrojudge/src/cases.ts）除了拿题目 config，还会读测试数据目录里的
 *     config.yaml 并 merge 进来。所以 answers 只有放进 config.yaml 才能到达判题机，
 *     否则 objective.ts 里 `Object.keys(config.answers)` 会抛
 *     「Cannot convert undefined or null to object」。
 *   - 题目 config 字段同样存成 YAML 字符串，一是和站点现有题目一致，
 *     二是让 `{ config: /type: objective/ }` 这类查询能命中。
 */
export function buildConfigYaml(answers: Record<string, any>): string {
    const lines = ['type: objective', 'answers:'];
    for (const [key, value] of Object.entries(answers)) {
        const ans = Array.isArray(value) ? value[0] : value;
        const score = Array.isArray(value) ? value[1] : 2;
        lines.push(`  '${key}':`);
        if (Array.isArray(ans)) {
            const items = ans.length ? ans.map((a) => `'${a}'`).join(', ') : '';
            lines.push(`    - [${items}]`);
        } else {
            const text = (ans === undefined || ans === null || ans === '') ? "''" : String(ans);
            lines.push(`    - ${text}`);
        }
        lines.push(`    - ${score}`);
    }
    return `${lines.join('\n')}\n`;
}

// ============================================================
// 上传原文件到「我的文件」并拿到可访问链接
// ============================================================

/** 洗掉文件名里的非法字符（对齐 hydrooj 的 Types.Filename） */
function safeFilename(originalName: string): string {
    const base = String(originalName || '').split(/[\\/]/).pop() || '';
    const cleaned = base
        .replace(/[<>:"|?*\x00-\x1f]/g, '_')
        .replace(/\s+/g, ' ')
        .replace(/^\.+/, '')
        .trim();
    if (!cleaned) return 'exam.pdf';
    return cleaned.length > 120 ? `${cleaned.slice(0, 100)}${cleaned.slice(-15)}` : cleaned;
}

type UserFileEntry = { _id: string, name: string, size: number, lastModified: Date, etag: string };

/**
 * 把上传的文件存进「我的文件」，返回可以给模型读的链接。
 *
 * 做法完全对齐 hydrooj 自己的 FilesHandler.postUploadFile（handler/misc.ts）：
 *   1. 存储 key 就是 `user/<uid>/<文件名>`；
 *   2. 记录写进用户文档的 `_files`，这样在「我的文件」页面能看到、能管理；
 *   3. 对外的下载地址是 `/file/<uid>/<文件名>`（fs_download 路由，公开可访问，
 *      服务端会 302 到签名链接）。
 *
 * 之所以不能图省事用 storage.put 的 _id 形式：/file/:uid/:filename 是**按路径**
 * 反查文件的（storage.getMeta(target)），路径对不上就会 404/500。
 */
async function uploadToUserFiles(
    filepath: string, originalName: string, udoc: any, base: string, ctxUser: any,
): Promise<{ filename: string, url: string, size: number }> {
    const buf = await fsp.readFile(filepath);
    const wanted = safeFilename(originalName);
    const existing: UserFileEntry[] = (udoc._files || []) as any;

    // 重名就加时间戳前缀，避免覆盖用户文件
    let filename = wanted;
    if (existing.some((i) => i.name === filename)) {
        const dot = wanted.lastIndexOf('.');
        const stem = dot > 0 ? wanted.slice(0, dot) : wanted;
        const ext = dot > 0 ? wanted.slice(dot) : '';
        filename = `${Date.now()}-${stem}${ext}`;
    }

    // 配额检查（对齐 hydrooj 的文件上传逻辑，管理员不受限）
    if (!ctxUser.hasPriv(PRIV.PRIV_UNLIMITED_QUOTA)) {
        if (existing.length >= SystemModel.get('limit.user_files')) {
            throw new FileLimitExceededError('count');
        }
        const used = existing.reduce((sum, i) => sum + (i.size || 0), 0) + buf.length;
        if (used >= SystemModel.get('limit.user_files_size')) {
            throw new FileLimitExceededError('size');
        }
    }

    const target = `user/${udoc._id}/${filename}`;
    await StorageModel.put(target, buf, udoc._id);
    const meta = await StorageModel.getMeta(target);
    if (!meta) throw new ImportError('文件写入存储失败，请检查站点存储配置（本机 / AList）');

    // 登记到「我的文件」列表
    const files = existing.filter((i) => i.name !== filename);
    files.push({
        _id: filename,
        name: filename,
        size: meta.size,
        lastModified: new Date(meta.lastModified as any),
        etag: meta.etag,
    });
    await UserModel.setById(udoc._id, { _files: files as any });

    const url = `${base.replace(/\/+$/, '')}/file/${udoc._id}/${encodeURIComponent(filename)}`;
    return { filename, url, size: buf.length };
}

/** 从请求里推断站点对外的基地址（可用系统设置覆盖） */
function resolvePublicBase(handler: any): string {
    const configured = String(SystemModel.get('objective_import.publicBase') || '').trim();
    if (configured) return configured.replace(/\/+$/, '');
    const headers = handler.request?.headers || {};
    const host = headers['x-forwarded-host'] || headers.host || '';
    const proto = headers['x-forwarded-proto'] || 'http';
    return `${proto}://${host}`.replace(/\/+$/, '');
}

/** 内网地址提醒（服务器还没配公网域名/IP 时，外部模型是读不到这个链接的） */
function warnIfPrivate(base: string) {
    if (!/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(base)) return;
    logger.warn(
        '当前文件链接用的是内网地址（%s），外部模型大概率访问不到。'
        + '等站点配好公网域名/IP 后，把系统设置「客观题导入 → 站点对外地址」填上即可。',
        base,
    );
}

// ============================================================
// Handler
// ============================================================

class ObjectiveImportHandler extends Handler {
    async get() {
        this.response.template = 'objective_import.html';
        this.response.body = {
            maxChars: MAX_INPUT_CHARS,
            // ⚠️ 千万别叫 model：nunjucks 里 `model` 是 Hydro 的全局（model.system.get /
            // model.user …），模板自己传同名变量会把它覆盖成字符串，
            // 布局渲染到 nav / login_dialog 里的 model.system.get(...) 就会炸：
            // "Unable to call `model[system][get]`, which is undefined or falsey"
            // 建题实际会走哪些通道（DeepSeek 官方），给页面做个提示
            aiModel: resolveImportChannels().map((ch) => `${ch.label}（${ch.model}）`).join(' → ') || '未配置任何 AI 渠道',
            publicBase: String(SystemModel.get('objective_import.publicBase') || ''),
        };
    }

    @param('title', Types.String, true)
    @param('hidden', Types.Boolean)
    @param('useUrl', Types.Boolean)
    async post(domainId: string, title: string, hidden: boolean, useUrl: boolean) {
        this.checkPerm(PERM.PERM_CREATE_PROBLEM);
        const file = (this.request as any).files?.file;
        if (!file) throw new ImportError('请选择要导入的文件（.pdf / .md / .txt）');

        const filename = file.originalFilename || file.name || '';
        const ext = (filename.split('.').pop() || '').toLowerCase();
        if (!['pdf', 'md', 'markdown', 'txt', 'text'].includes(ext)) {
            throw new ImportError(`不支持的文件类型 .${ext}，目前只支持 .pdf / .md / .txt`);
        }

        let converted: ReturnType<typeof parseAIOutput> | null = null;

        // ---- 路线 1：原文件存进「我的文件」，把链接丢给模型让它自己读 ----
        // 扫描版 / 图表公式多的卷子走这条最靠谱（模型能直接看到原件）。
        if (useUrl) {
            let fileUrl = '';
            try {
                const base = resolvePublicBase(this);
                warnIfPrivate(base);
                const uploaded = await uploadToUserFiles(
                    file.filepath, filename, this.user, base, this.user,
                );
                fileUrl = uploaded.url;
                logger.info(
                    '原文件已存入「我的文件」（%d 字节）：%s', uploaded.size, fileUrl,
                );

                const raw = await callModel(buildFilePrompt(fileUrl, uploaded.filename));
                if (raw.replace(/\s/g, '').includes(AI_CANNOT_READ)) {
                    throw new ImportError('模型表示读不到这个文件链接');
                }
                converted = parseAIOutput(raw);
                logger.info('直读原文件成功：%d 道题', Object.keys(converted.answers).length);
            } catch (e: any) {
                logger.warn(
                    '直读原文件失败（%s），改用本地抽文本重试%s',
                    e?.message || e,
                    fileUrl ? `（文件仍保留在「我的文件」：${fileUrl}）` : '',
                );
            }
        }

        // ---- 路线 2（默认 / 回退）：本地抽文本再喂给模型 ----
        if (!converted) {
            logger.info('抽取文本中: %s', filename);
            let text = await extractText(file.filepath, filename);
            text = text.replace(/\r\n?/g, '\n').trim();
            if (!text) {
                throw new ImportError(
                    '文件里没有读出文本内容。如果是扫描版 PDF，请勾选「直读原文件」再传一次。',
                );
            }
            let truncated = false;
            if (text.length > MAX_INPUT_CHARS) {
                text = text.slice(0, MAX_INPUT_CHARS);
                truncated = true;
            }
            logger.info('文本长度 %d%s，开始调用 AI 转换', text.length, truncated ? '（已截断）' : '');
            const raw = await callModel(`${SYSTEM_PROMPT}\n\n【试卷原文开始】\n${text}\n【试卷原文结束】`);
            converted = parseAIOutput(raw);
        }

        const { title: aiTitle, content, answers } = converted;

        const nQuestion = Object.keys(answers).length;
        logger.info('AI 转换完成：%d 道题，题面 %d 字', nQuestion, content.length);

        const docId = await ProblemModel.add(
            domainId, '', (title || '').trim() || aiTitle, content, this.user._id, ['客观题'], { hidden: !!hidden },
        );

        // 题目 config 存 YAML 字符串（与站点上手工上传的真题格式一致）
        const configYaml = buildConfigYaml(answers);
        await ProblemModel.edit(domainId, docId, { config: configYaml } as any);

        // 关键：answers 必须同时写进 config.yaml 测试数据，判题机才读得到。
        // 顺带也解决了「客观题没有测试数据时 judge 直接抛
        // FormatError: Problem data not found.」的问题——cacheOpen 要求至少有一个测试数据文件。
        await ProblemModel.addTestdata(
            domainId, docId, 'config.yaml',
            Buffer.from(configYaml, 'utf-8'), this.user._id,
        );

        logger.info('已创建客观题 docId=%d', docId);
        this.response.redirect = this.url('problem_detail', { pid: docId });
        return;
    }
}

export async function apply(ctx: Context) {
    ctx.inject(['setting'], (c) => {
        c.setting.SystemSetting(
            SettingModel.Setting(
                'objective_import', 'objective_import.publicBase', '', 'text',
                '站点对外地址',
                '「直读原文件」时拼文件链接用的基地址，例如 https://oj.52steam.run。'
                + '留空则自动用当前访问域名。注意：如果服务器还只有内网地址，'
                + '外部模型访问不到这个链接，配好公网域名/IP 后请在这里填上。',
            ),
        );
    });

    ctx.Route('objective_import', '/problem/import/objective', ObjectiveImportHandler, PERM.PERM_CREATE_PROBLEM);
    ctx.injectUI('ProblemAdd', 'objective_import', { icon: 'quiz', text: '导入客观题（AI 改编）' });

    ctx.i18n.load('zh', {
        objective_import: '客观题导入',
        'objective_import.publicBase': '站点对外地址',
    });

    logger.info('objective-import addon initialized');
}
