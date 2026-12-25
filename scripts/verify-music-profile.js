/**
 * 歌曲/歌手档案功能的结构验收。
 *
 * 覆盖 P1（识别层）~ P4（展示层）的关键约定：
 *   1. 三语 i18n key 齐全且集合一致（档案相关命名空间）
 *   2. 两个档案 Modal 已注册，且详情页有入口
 *   3. 纯逻辑模块零依赖且导出被单测断言（verify:conventions 已覆盖，这里只做存在性检查）
 *   4. 获奖记录恒为「不可用」——不得伪造
 *   5. Last.fm 署名要求存在
 *
 * 用法：node scripts/verify-music-profile.js
 */

// 本文件由 Node 直接执行（`npm run verify:music-profile`），是 CommonJS 脚本；
// require 是有意为之，不是 TypeScript 模块里的误用。
/* eslint-disable @typescript-eslint/no-require-imports */

const fs = require("node:fs");
const path = require("node:path");

const repoRoot = path.resolve(__dirname, "..");
const problems = [];
const addProblem = (detail) => problems.push(detail);

const read = (relativePath) =>
    fs.readFileSync(path.join(repoRoot, relativePath), "utf8");

const exists = (relativePath) =>
    fs.existsSync(path.join(repoRoot, relativePath));

/* ------------------------------------------------------------------ *
 * 1. i18n：三语 key 齐全
 * ------------------------------------------------------------------ */

const langFiles = ["zh-CN.json", "en-US.json", "zh-TW.json"];

function flattenI18n(obj, prefix = "") {
    const keys = new Set();
    for (const [name, value] of Object.entries(obj ?? {})) {
        const key = prefix ? `${prefix}.${name}` : name;
        if (value && typeof value === "object" && !Array.isArray(value)) {
            for (const sub of flattenI18n(value, key)) {
                keys.add(sub);
            }
        } else {
            keys.add(key);
        }
    }
    return keys;
}

const requiredKeys = [
    "music_detail.song_profile",
    "music_detail.artist_profile",
    "modal.song_profile",
    "modal.song_profile_basic",
    "modal.song_profile_year",
    "modal.song_profile_background",
    "modal.song_profile_awards",
    "modal.song_profile_awards_unavailable",
    "modal.song_profile_sources",
    "modal.song_profile_refresh",
    "modal.song_profile_view_artist",
    "modal.song_profile_not_matched",
    "modal.artist_profile",
    "modal.artist_profile_bio",
    "modal.artist_profile_similar",
    "modal.artist_profile_sources",
    "modal.artist_profile_refresh",
    "modal.artist_profile_back_to_song",
];

const langData = {};
for (const name of langFiles) {
    const file = path.join(repoRoot, "res", "lang", name);
    if (!fs.existsSync(file)) {
        addProblem(`缺少语言文件 res/lang/${name}`);
        continue;
    }
    const json = JSON.parse(fs.readFileSync(file, "utf8"));
    langData[name] = { json, keys: flattenI18n(json) };
}

for (const [name, data] of Object.entries(langData)) {
    for (const key of requiredKeys) {
        if (!data.keys.has(key)) {
            addProblem(`res/lang/${name} 缺少 key「${key}」`);
        }
    }
}

// 三语集合必须一致
if (Object.keys(langData).length === langFiles.length) {
    const union = new Set();
    for (const data of Object.values(langData)) {
        for (const key of data.keys) {
            union.add(key);
        }
    }
    for (const name of langFiles) {
        const missing = [...union].filter(
            (key) => !langData[name].keys.has(key),
        );
        if (missing.length) {
            addProblem(
                `res/lang/${name} 与其它语种差 ${missing.length} 个 key：${missing
                    .slice(0, 10)
                    .join(", ")}`,
            );
        }
    }
}

/* ------------------------------------------------------------------ *
 * 2. 组件注册与详情页入口
 * ------------------------------------------------------------------ */

const templateFiles = {
    SongProfile: "src/renderer/components/Modal/templates/SongProfile/index.tsx",
    ArtistProfile:
        "src/renderer/components/Modal/templates/ArtistProfile/index.tsx",
};

for (const file of Object.values(templateFiles)) {
    if (!exists(file)) {
        addProblem(`缺少档案弹窗模板 ${file}`);
    }
    if (!exists(file.replace(/\.tsx$/, ".scss"))) {
        addProblem(`缺少档案弹窗样式 ${file.replace(/\.tsx$/, ".scss")}`);
    }
}

const templatesIndex = "src/renderer/components/Modal/templates/index.ts";
if (exists(templatesIndex)) {
    const text = read(templatesIndex);
    for (const name of Object.keys(templateFiles)) {
        if (!text.includes(`import ${name} from "./${name}"`)) {
            addProblem(`templates/index.ts 未导入 ${name}`);
        }
        if (!new RegExp(`\\b${name},`).test(text)) {
            addProblem(`templates/index.ts 未注册 ${name}`);
        }
    }
}

const musicDetail = "src/renderer/components/MusicDetail/index.tsx";
if (exists(musicDetail)) {
    const text = read(musicDetail);
    if (!text.includes("showModal(\"SongProfile\"")) {
        addProblem("MusicDetail 缺少 SongProfile 入口");
    }
    /**
     * 歌手资料入口已并入「背景信息」弹窗 —— 详情页不再单列「歌手资料」按钮，
     * 避免两个入口指向同一份资料。断言因此改为：
     * 详情页不得再有独立入口，且背景信息弹窗内必须提供「查看歌手资料」。
     */
    if (text.includes("showModal(\"ArtistProfile\"")) {
        addProblem(
            "MusicDetail 不应再有独立的 ArtistProfile 入口（已并入背景信息弹窗）",
        );
    }
    const songProfile = "src/renderer/components/Modal/templates/SongProfile/index.tsx";
    if (!exists(songProfile)) {
        addProblem("缺少 SongProfile 弹窗源码");
    } else if (!read(songProfile).includes("showModal(\"ArtistProfile\"")) {
        addProblem("SongProfile 缺少 ArtistProfile 入口（查看歌手资料）");
    }
}

/* ------------------------------------------------------------------ *
 * 3. 纯逻辑模块与关键文件
 * ------------------------------------------------------------------ */

const requiredFiles = [
    "src/renderer/core/music-identify/identity.pure.ts",
    "src/renderer/core/music-identify/identity.pure.test.ts",
    "src/renderer/core/music-identify/acoustid.ts",
    "src/renderer/core/music-identify/musicbrainz.ts",
    "src/renderer/core/music-identify/index.ts",
    "src/renderer/core/artist-profile/profile-merge.pure.ts",
    "src/renderer/core/artist-profile/profile-merge.pure.test.ts",
    "src/renderer/core/artist-profile/theaudiodb.ts",
    "src/renderer/core/artist-profile/lastfm.ts",
    "src/renderer/core/artist-profile/musicbrainz.ts",
    "src/renderer/core/artist-profile/index.ts",
    "src/renderer/core/artist-profile/use-profile.ts",
];

for (const file of requiredFiles) {
    if (!exists(file)) {
        addProblem(`缺少档案功能文件 ${file}`);
    }
}

/* ------------------------------------------------------------------ *
 * 4. 获奖记录不得伪造
 * ------------------------------------------------------------------ */

const mergeFile = "src/renderer/core/artist-profile/profile-merge.pure.ts";
if (exists(mergeFile)) {
    const text = read(mergeFile);
    if (!/awards:\s*\{\s*available:\s*false/.test(text)) {
        addProblem("获奖记录必须恒为 available: false（不得伪造）");
    }
    if (!/awards_unavailable|no_free_award|三源无免费结构化获奖字段/.test(text)) {
        addProblem("获奖记录缺少「不可用」说明文案");
    }
}

/* ------------------------------------------------------------------ *
 * 5. Last.fm 署名要求
 * ------------------------------------------------------------------ */

const lastfmFile = "src/renderer/core/artist-profile/lastfm.ts";
if (exists(lastfmFile)) {
    const text = read(lastfmFile);
    if (!/powered by Last\.fm/.test(text)) {
        addProblem("Last.fm 客户端缺少「powered by Last.fm」署名说明");
    }
}

/* ------------------------------------------------------------------ *
 * 6. 纯模块零依赖（抽查两个关键 pure 模块）
 * ------------------------------------------------------------------ */

for (const file of [
    "src/renderer/core/music-identify/identity.pure.ts",
    "src/renderer/core/artist-profile/profile-merge.pure.ts",
]) {
    if (!exists(file)) {
        continue;
    }
    const text = read(file);
    for (const [pattern, why] of [
        [/from\s+["']@\/[^"']+["']/, "@/ 别名"],
        [/from\s+["']@shared\/[^"']+["']/, "@shared/ 别名"],
        [/from\s+["']electron["']/, "electron"],
        [/from\s+["']react["']/, "react"],
    ]) {
        if (pattern.test(text)) {
            addProblem(`${file} 引入了${why}，纯逻辑模块必须零依赖`);
        }
    }
}

/* ------------------------------------------------------------------ *
 * 7. P5 合规：署名落位 + 回链 + 设置项 + 禁内置凭据
 * ------------------------------------------------------------------ */

/** 展示层署名与回链 */
for (const [label, file] of [
    ["SongProfile", "src/renderer/components/Modal/templates/SongProfile/index.tsx"],
    ["ArtistProfile", "src/renderer/components/Modal/templates/ArtistProfile/index.tsx"],
]) {
    if (!exists(file)) {
        continue;
    }
    const text = read(file);
    if (!/powered_by/.test(text)) {
        addProblem(`${label} 缺少 Last.fm 署名文案`);
    }
    if (!/last\.fm/i.test(text) || !/openExternal/.test(text)) {
        addProblem(`${label} 缺少指向 last.fm 的回链（ToS 要求署名 + 回链）`);
    }
    if (!/data_notice/.test(text)) {
        addProblem(`${label} 缺少「第三方数据，社区贡献」声明`);
    }
}

/** 设置项已挂载 */
const settingItem =
    "src/renderer/pages/main-page/views/setting-view/components/MusicProfileSettingItem/index.tsx";
if (!exists(settingItem)) {
    addProblem(`缺少档案服务设置项 ${settingItem}`);
} else {
    const text = read(settingItem);
    for (const keyPath of [
        "acoustid.enabled",
        "acoustid.clientKey",
        "theaudiodb.apiKey",
    ]) {
        if (!text.includes(`"${keyPath}"`)) {
            addProblem(`档案设置项未配置 ${keyPath}`);
        }
    }
}

const networkRouter =
    "src/renderer/pages/main-page/views/setting-view/routers/Network/index.tsx";
if (exists(networkRouter)) {
    const text = read(networkRouter);
    if (!text.includes("MusicProfileSettingItem")) {
        addProblem("设置页 Network 路由未挂载 MusicProfileSettingItem");
    }
}

/**
 * 禁内置凭据：源码里不得出现硬编码的 API key / secret。
 *
 * 判据：长度 ≥ 12 的、看起来像随机凭据的字符串字面量。
 * 排除项：URL、官方公开的测试 key（"123"）、明显的占位符（key/secret/token 等词）。
 */
const CREDENTIAL_LIKE =
    /["'`]([A-Za-z0-9]{12,})["'`]/g;

const credentialAllowList = new Set([
    "123", // TheAudioDB 官方测试 key
]);

const credentialFiles = [
    "src/renderer/core/music-identify/acoustid.ts",
    "src/renderer/core/music-identify/index.ts",
    "src/renderer/core/artist-profile/theaudiodb.ts",
    "src/renderer/core/artist-profile/lastfm.ts",
    "src/renderer/core/artist-profile/index.ts",
    "src/renderer/core/artist-profile/musicbrainz.ts",
    "src/renderer/core/music-identify/musicbrainz.ts",
    "src/renderer/components/Modal/templates/SongProfile/index.tsx",
    "src/renderer/components/Modal/templates/ArtistProfile/index.tsx",
    "src/renderer/pages/main-page/views/setting-view/components/MusicProfileSettingItem/index.tsx",
];

for (const file of credentialFiles) {
    if (!exists(file)) {
        continue;
    }
    const text = read(file);
    CREDENTIAL_LIKE.lastIndex = 0;
    let match;
    while ((match = CREDENTIAL_LIKE.exec(text))) {
        const value = match[1];
        if (credentialAllowList.has(value)) {
            continue;
        }
        // 明显是占位符/说明文字（含 key/secret/token/api 等词）
        if (/key|secret|token|api|client|test|demo|example|your/i.test(value)) {
            continue;
        }
        // 十六进制 UUID / commit 之类（32 位 hex）多为 MBID 或哈希，不是凭据
        if (/^[0-9a-f]{32}$/i.test(value)) {
            continue;
        }
        // 组件名 / 类型名 / 枚举值等标识符形态（首字母大写、纯字母）不是凭据
        if (/^[A-Z][A-Za-z]*$/.test(value)) {
            continue;
        }
        addProblem(
            `${file} 疑似内置凭据字面量「${value.slice(0, 6)}…」（长度 ${value.length}）：凭据必须由用户自行填写`,
        );
    }
}

/** 配置默认值必须为空串（不得预置任何 key） */
const defaultConfig = "src/shared/app-config/default-app-config.ts";
if (exists(defaultConfig)) {
    const text = read(defaultConfig);
    for (const key of [
        "acoustid.clientKey",
        "theaudiodb.apiKey",
    ]) {
        if (!new RegExp(`"${key.replace(/\./g, "\\.")}":\\s*""`).test(text)) {
            addProblem(`${key} 的默认值必须为空串（不得预置凭据）`);
        }
    }
}

/* ------------------------------------------------------------------ *
 * 档案缓存（30 天 TTL）
 * ------------------------------------------------------------------ */

const cacheFiles = [
    "src/types/media.d.ts",
    "src/renderer/core/db/music-sheet-db.ts",
    "src/renderer/core/artist-profile/profile-cache.pure.ts",
    "src/renderer/core/artist-profile/profile-cache.pure.test.ts",
    "src/renderer/core/artist-profile/profile-cache.ts",
];
for (const file of cacheFiles) {
    if (!exists(file)) {
        addProblem(`缺少档案缓存文件 ${file}`);
    }
}

const dbText = read("src/renderer/core/db/music-sheet-db.ts");
if (!dbText.includes("musicProfile: Table<IMusic.IMusicProfileCacheItem>")) {
    addProblem("Dexie 未声明 musicProfile 表字段");
}
if (!dbText.includes("this.version(1.7).stores(")) {
    addProblem("Dexie 未递增到 version(1.7)");
}
if (!dbText.includes("musicProfile: \"&cacheKey, kind, at\"")) {
    addProblem("musicProfile 索引定义缺失或不正确");
}
if (!read("src/types/media.d.ts").includes("interface IMusicProfileCacheItem")) {
    addProblem("media.d.ts 缺少 IMusicProfileCacheItem 类型");
}

const cachePureText = read("src/renderer/core/artist-profile/profile-cache.pure.ts");
if (
    !/PROFILE_TTL_MS\s*=\s*30\s*\*\s*24\s*\*\s*60\s*\*\s*60\s*\*\s*1000/.test(
        cachePureText,
    )
) {
    addProblem("档案缓存 TTL 必须为 30 天");
}
for (const fn of [
    "songCacheKey",
    "artistCacheKey",
    "isFresh",
    "hasProfileContent",
]) {
    if (!new RegExp(`export function ${fn}\\b`).test(cachePureText)) {
        addProblem(`缓存 pure 模块缺少导出 ${fn}`);
    }
}

const cacheStoreText = read("src/renderer/core/artist-profile/profile-cache.ts");
for (const fn of [
    "getCachedSongProfile",
    "getCachedArtistProfile",
    "putCachedSongProfile",
    "putCachedArtistProfile",
    "clearProfileCache",
    "pruneExpiredProfiles",
]) {
    if (!new RegExp(`export async function ${fn}\\b`).test(cacheStoreText)) {
        addProblem(`缓存 store 缺少导出 ${fn}`);
    }
}

const assemblyText = read("src/renderer/core/artist-profile/index.ts");
if (!assemblyText.includes("getCachedSongProfile(cacheKey)")) {
    addProblem("buildSongProfile 未读缓存");
}
if (!assemblyText.includes("putCachedSongProfile(cacheKey, merged)")) {
    addProblem("buildSongProfile 未写回缓存");
}
// 12-20 起读歌手档案缓存时会传入查询名做防错配校验，
// 故按「调用 getCachedArtistProfile(cacheKey, ...)」匹配，不绑死参数个数。
if (!/getCachedArtistProfile\(\s*cacheKey\b/.test(assemblyText)) {
    addProblem("buildArtistProfile 未读缓存");
}
if (!assemblyText.includes("putCachedArtistProfile(cacheKey, merged)")) {
    addProblem("buildArtistProfile 未写回缓存");
}
if ((assemblyText.match(/force\?: boolean/g) ?? []).length < 2) {
    addProblem("两个 build 函数都必须支持 force 跳过缓存");
}
if ((assemblyText.match(/if \(!input\.force\)/g) ?? []).length < 2) {
    addProblem("两个 build 函数都必须在 !force 时才读缓存");
}
if (
    !assemblyText.includes(
        'buildSearchKey({ title: "", artist: artistName })',
    )
) {
    addProblem("buildArtistProfile 未按统一搜索键清洗查询名");
}

const hookText = read("src/renderer/core/artist-profile/use-profile.ts");
if (!hookText.includes("force: options?.force || tick > 0")) {
    addProblem("useSongProfile 的 reload 未强制跳过缓存");
}
if (!hookText.includes("force: force || tick > 0")) {
    addProblem("useArtistProfile 的 reload 未强制跳过缓存");
}

/* ------------------------------------------------------------------ *
 * 导航与展示：歌手档案返回歌曲档案 + 背景图不压正文
 * ------------------------------------------------------------------ */

const songProfileText = read(
    "src/renderer/components/Modal/templates/SongProfile/index.tsx",
);
const artistProfileText = read(
    "src/renderer/components/Modal/templates/ArtistProfile/index.tsx",
);
const artistProfileScss = read(
    "src/renderer/components/Modal/templates/ArtistProfile/index.scss",
);

// 返回链：歌曲档案跳转时透传 backToSong，歌手档案据此渲染返回按钮
if (!songProfileText.includes("backToSong:")) {
    addProblem("歌曲档案跳转歌手档案时未透传 backToSong 还原信息");
}
if (!artistProfileText.includes("backToSongProfile")) {
    addProblem("歌手档案缺少「返回歌曲档案」的处理函数");
}
if (!artistProfileText.includes("showModal(\"SongProfile\"")) {
    addProblem("歌手档案的返回按钮未重新打开歌曲档案");
}
if (!artistProfileText.includes("modal.artist_profile_back_to_song")) {
    addProblem("歌手档案缺少「返回歌曲档案」按钮文案");
}
// 相似艺人跳转继续透传返回链（在 showModal("ArtistProfile") 调用块内）
const similarJump = artistProfileText.match(
    /showModal\("ArtistProfile",\s*\{[\s\S]{0,400}?\}\)/,
);
if (!similarJump || !similarJump[0].includes("backToSong")) {
    addProblem("相似艺人跳转未透传 backToSong，返回链会中断");
}
// 复用已解析 MBID，避免返回时重新触发识别链
if (!hookText.includes("options?.resolvedRecordingMbid")) {
    addProblem("useSongProfile 未支持复用已解析的 recordingMbid");
}
if (!songProfileText.includes("useSongProfile(musicItem, props)")) {
    addProblem("歌曲档案未把还原信息传给 useSongProfile");
}

// 背景图：不得把 fanart 设为整个容器背景（会压住正文文字）。
// 只检查「容器 div 开标签」，避免误匹配 banner 内的合法背景写法。
const containerOpenTag = artistProfileText.match(
    /<div\s+className="modal--artist-profile-container[^"]*"[^>]*>/,
);
if (!containerOpenTag) {
    addProblem("歌手档案容器 div 未找到");
} else if (containerOpenTag[0].includes("backgroundImage")) {
    addProblem("歌手档案仍把 fanart 设为整个容器背景，会压住正文文字");
}
if (!artistProfileText.includes("className=\"artist-banner\"")) {
    addProblem("歌手档案缺少独立的 banner 区承载背景图");
}
if (!artistProfileScss.includes("artist-banner")) {
    addProblem("歌手档案 banner 样式缺失");
}
if (!artistProfileScss.includes("linear-gradient")) {
    addProblem("歌手档案 banner 缺少渐变遮罩，文字可能不清晰");
}

/* ------------------------------------------------------------------ *
 * MusicBrainz 自动重试：503 偶发，必须自动重试而非直接返回空
 * ------------------------------------------------------------------ */

const retryPureFile =
    "src/renderer/core/music-identify/mb-retry.pure.ts";
const retryRunnerFile = "src/renderer/core/music-identify/mb-retry.ts";
if (!exists(retryPureFile)) {
    addProblem(`缺少重试纯模块 ${retryPureFile}`);
}
if (!exists(retryRunnerFile)) {
    addProblem(`缺少重试执行器 ${retryRunnerFile}`);
}
const retryPure = exists(retryPureFile) ? read(retryPureFile) : "";
if (!retryPure.includes("export function shouldRetry")) {
    addProblem("重试纯模块缺少 shouldRetry 判定");
}
if (!retryPure.includes("429") || !retryPure.includes("503")) {
    addProblem("重试判定必须覆盖 429 限流与 503 服务端错误");
}
if (!retryPure.includes("retryDelayMs")) {
    addProblem("重试纯模块缺少退避计算 retryDelayMs");
}
if (!retryPure.includes("MB_MAX_RETRY_AFTER_S")) {
    addProblem("重试未对 Retry-After 设上限，异常服务端值会导致长时间卡死");
}

const identifyIndex = read("src/renderer/core/music-identify/index.ts");
const profileIndex = read("src/renderer/core/artist-profile/index.ts");
for (const [label, text] of [
    ["识别层", identifyIndex],
    ["档案层", profileIndex],
]) {
    if (!text.includes("withMbRetry")) {
        addProblem(`${label} mbGet 未接入自动重试`);
    }
}
// 重试必须在串行限流链内部：withMbRetry 的回调里要有限流等待
const identifyRetryBody = identifyIndex.match(
    /withMbRetry\(async \(\) => \{([\s\S]*?\n {8}\})\);/,
);
if (!identifyRetryBody || !identifyRetryBody[1].includes("MB_MIN_INTERVAL_MS")) {
    addProblem("识别层重试未嵌套在串行限流内，可能违反 MB ≤1 req/s");
}

/* ------------------------------------------------------------------ *
 * 走线健壮性 + 关闭按钮 + 繁简转换
 * ------------------------------------------------------------------ */

const adbClient = read("src/renderer/core/artist-profile/theaudiodb.ts");
if (!adbClient.includes("export async function lookupArtistByName")) {
    addProblem("TheAudioDB 缺少按名称查询函数，MB 失败时无法降级");
}
if (!adbClient.includes("search.php?s=")) {
    addProblem("TheAudioDB 名称查询未使用 search.php 端点");
}
// 构建层：无 MBID 时要用名称查，不能被 artistMbid 门控
if (!profileIndex.includes("lookupArtistByName(adbGet, adbKey")) {
    addProblem("buildArtistProfile 未在无 MBID 时按名称查 TheAudioDB");
}
// 按钮门控：不能只认 artistMbid
if (!songProfileText.includes("artistMbid || artistNameForProfile")) {
    addProblem("「查看歌手档案」按钮仍只认 artistMbid，MB 失败时会变灰");
}
if (songProfileText.includes("data-disabled={!artistMbid}")) {
    addProblem("歌曲档案按钮门控未改，仍是 data-disabled={!artistMbid}");
}

// 关闭按钮：X 必须阻断冒泡并显式 hideModal
const baseComponent = read(
    "src/renderer/components/Modal/templates/Base/index.tsx",
);
const closeTag = baseComponent.match(
    /className="components--modal-base-header-close[^"]*"([\s\S]*?)>\s*<SvgAsset/,
);
if (!closeTag) {
    addProblem("Base 关闭按钮结构未找到");
} else {
    if (!closeTag[1].includes("onMouseDown={(e) => e.stopPropagation()}")) {
        addProblem("关闭按钮未阻断 mousedown 冒泡，可能被遮罩层误判");
    }
    if (!closeTag[1].includes("hideModal()")) {
        addProblem("关闭按钮未显式调用 hideModal");
    }
}

// 繁简转换：合并层必须转简体中文传记
const mergePure = read("src/renderer/core/artist-profile/profile-merge.pure.ts");
if (!mergePure.includes("toSimplifiedChinese(text(adb.strBiographyCN))")) {
    addProblem("TheAudioDB 中文传记未转简体，会显示繁体");
}
if (!exists("src/renderer/core/artist-profile/zh-convert.pure.ts")) {
    addProblem("缺少繁简转换纯模块");
}

/* ------------------------------------------------------------------ *
 * 查询名归一 + iTunes 兜底（中文 / 拉丁名歌手歌曲）
 * ------------------------------------------------------------------ */

const queryNameFile = "src/renderer/core/artist-profile/query-name.pure.ts";
if (!exists(queryNameFile)) {
    addProblem(`缺少查询名归一纯模块 ${queryNameFile}`);
}
const queryName = exists(queryNameFile) ? read(queryNameFile) : "";
if (!queryName.includes("export function buildQueryNameCandidates")) {
    addProblem("查询名归一模块缺少 buildQueryNameCandidates");
}
if (!queryName.includes("export function stripAccents")) {
    addProblem("查询名归一模块缺少 stripAccents（去重音候选）");
}
if (!queryName.includes("export function splitParenParts")) {
    addProblem("查询名归一模块缺少 splitParenParts（括号内外拆分）");
}
if (!exists("src/renderer/core/artist-profile/query-name.pure.test.ts")) {
    addProblem("查询名归一模块缺少配套单测");
}

// 装配层必须真的用上候选名与 iTunes
if (!profileIndex.includes("buildQueryNameCandidates")) {
    addProblem("装配层未使用查询名归一，括号名仍会检索失败");
}
if (!profileIndex.includes("tryByCandidates")) {
    addProblem("装配层缺少「候选名依次尝试、命中即停」逻辑");
}
if (!profileIndex.includes("searchArtist(itunesGet")) {
    addProblem("装配层未接入 iTunes 歌手兜底");
}
if (!profileIndex.includes("searchTrack(itunesGet")) {
    addProblem("装配层未接入 iTunes 曲目兜底");
}
if (!exists("src/renderer/core/artist-profile/itunes.ts")) {
    addProblem("缺少 iTunes 客户端");
}
const itunesClient = exists("src/renderer/core/artist-profile/itunes.ts")
    ? read("src/renderer/core/artist-profile/itunes.ts")
    : "";
if (!itunesClient.includes("itunes.apple.com/search")) {
    addProblem("iTunes 客户端地址不正确");
}
if (!itunesClient.includes("country")) {
    addProblem("iTunes 客户端缺少 storefront 参数，中文条目会 0 条");
}
// 合并层必须把 iTunes 纳入可用性判定与字段兜底
const mergePure2 = read("src/renderer/core/artist-profile/profile-merge.pure.ts");
if (!mergePure2.includes("itunes: Boolean")) {
    addProblem("合并层未记录 iTunes 来源可用性");
}
if (!mergePure2.includes("pushUniqueField(genres, it.primaryGenreName, \"itunes\")")) {
    addProblem("合并层未用 iTunes 流派兜底");
}
// 弹窗要显示 iTunes 来源
const songProfileText2 = read(
    "src/renderer/components/Modal/templates/SongProfile/index.tsx",
);
const artistProfileText2 = read(
    "src/renderer/components/Modal/templates/ArtistProfile/index.tsx",
);
if (!songProfileText2.includes("data.availability.itunes")) {
    addProblem("歌曲档案弹窗未显示 iTunes 来源");
}
if (!artistProfileText2.includes("data.availability.itunes")) {
    addProblem("歌手档案弹窗未显示 iTunes 来源");
}

/* ------------------------------------------------------------------ *
 * 百科传记源：百度百科 / 维基百科
 * ------------------------------------------------------------------ */

const baikeClient = read("src/renderer/core/artist-profile/baike.ts");
const wikiClient = read("src/renderer/core/artist-profile/wikipedia.ts");

if (!baikeClient.includes("wapbaike.baidu.com")) {
    addProblem("百度百科必须走 wapbaike 移动端端点（桌面端会触发安全验证）");
}
if (!baikeClient.includes("data-region=\"summary\"")) {
    addProblem("百度百科摘要定位必须用 data-region 属性（类名带构建 hash，改版即失效）");
}
if (!baikeClient.includes("BAIKE_MOBILE_UA")) {
    addProblem("百度百科请求必须带移动端 UA，否则触发安全验证");
}
if (!baikeClient.includes("error.html")) {
    addProblem("百度百科未处理条目不存在的情形（error.html）");
}
if (!wikiClient.includes("prop=extracts") || !wikiClient.includes("exintro=1")) {
    addProblem("维基百科请求参数不正确（需 prop=extracts + exintro=1）");
}
if (!wikiClient.includes("CC BY-SA")) {
    addProblem("维基百科客户端缺少许可说明（CC BY-SA 需署名与回链）");
}

// 合并层：百科来源的字段与可用性
const mergePure3 = read("src/renderer/core/artist-profile/profile-merge.pure.ts");
if (!mergePure3.includes("baike: Boolean")) {
    addProblem("合并层未记录百度百科来源可用性");
}
if (!mergePure3.includes("wikipedia: Boolean")) {
    addProblem("合并层未记录维基百科来源可用性");
}
if (!mergePure3.includes("source: \"baike\"")) {
    addProblem("合并层未把百度百科作为传记来源");
}
// 原文链接必须透传（合规回链）
if (!mergePure3.includes("link: text(baike.link)")) {
    addProblem("百科传记未携带原文链接，违反署名与回链要求");
}
// 装配层：接入与开关
if (!profileIndex.includes("lookupArtistByBaike")) {
    addProblem("装配层未接入百度百科");
}
if (!profileIndex.includes("lookupWikiSummary")) {
    addProblem("装配层未接入维基百科");
}
if (!profileIndex.includes("readBaikeEnabled") || !profileIndex.includes("readWikipediaEnabled")) {
    addProblem("装配层未按配置开关控制百科源");
}
// 设置项：必须有开关（用户可关闭，尤其百度百科许可未开放）
const encyclopediaSettingItem = read(
    "src/renderer/pages/main-page/views/setting-view/components/MusicProfileSettingItem/index.tsx",
);
if (!encyclopediaSettingItem.includes("keyPath=\"baike.enabled\"")) {
    addProblem("设置页缺少百度百科开关（许可未开放，必须允许用户关闭）");
}
if (!encyclopediaSettingItem.includes("keyPath=\"wikipedia.enabled\"")) {
    addProblem("设置页缺少维基百科开关");
}
// 弹窗：来源显示 + 原文链接
const artistProfileText3 = read(
    "src/renderer/components/Modal/templates/ArtistProfile/index.tsx",
);
if (!artistProfileText3.includes("data.availability.baike")) {
    addProblem("歌手档案弹窗未显示百度百科来源");
}
if (!artistProfileText3.includes("data.bio.link")) {
    addProblem("歌手档案弹窗未提供百科原文链接（合规回链）");
}
// 配置默认值
const defaultCfg = read("src/shared/app-config/default-app-config.ts");
if (!defaultCfg.includes("\"baike.enabled\": true")) {
    addProblem("百度百科默认应开启");
}
if (!defaultCfg.includes("\"wikipedia.enabled\": false")) {
    addProblem("维基百科默认应关闭（需网络可达/代理）");
}

/* ------------------------------------------------------------------ *
 * 跑起来
 * ------------------------------------------------------------------ */

console.log("检查歌曲/歌手档案功能：");
console.log(`  i18n：检查 ${requiredKeys.length} 个必需 key × ${langFiles.length} 个语种`);
console.log("  组件：2 个档案弹窗 + 详情页入口");
console.log("  合规：署名回链 + 设置项 + 禁内置凭据");
console.log("  缓存：musicProfile 表 + 30 天 TTL + force 刷新");
console.log("  导航展示：歌手档案返回链 + 背景图不压正文");
console.log("  稳定性：MusicBrainz 自动重试（503/429）+ 串行限流内重试");
console.log("  走线健壮：ADB 按名称降级 + 按钮门控 + 关闭按钮 + 繁体转简体");
console.log("  查询归一：候选名拆分 + iTunes 兜底（中文/拉丁名）");
console.log("  百科传记：百度百科（默认开）+ 维基百科（默认关）+ 原文回链");

if (problems.length) {
    console.error(`\n✗ 发现 ${problems.length} 个问题：\n`);
    for (const detail of problems) {
        console.error(`  ${detail}\n`);
    }
    process.exit(1);
}
console.log("\n✓ 歌曲/歌手档案功能验收通过");
