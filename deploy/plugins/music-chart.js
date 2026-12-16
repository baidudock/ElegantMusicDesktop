/**
 * 音乐排行榜 —— 网易云音乐聚合插件
 *
 * 提供：排行榜 / 歌单详情 / 在线播放 / 搜索 / 歌词 / 歌单导入
 * 平台标识：音乐排行榜
 */

const axios = require('axios');

const PLATFORM = '音乐排行榜';
const API_HOST = 'https://music.163.com';

const SEARCH_PAGE_SIZE = 30;
const DETAIL_PAGE_SIZE = 50;

const USER_AGENT =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

const QUALITY_BITRATE = {
    low: 64000,
    standard: 128000,
    high: 320000,
    super: 999000,
};

const QUALITY_ORDER = ['low', 'standard', 'high', 'super'];

// 网易云 Web 接口在缺少客户端标识时只吐出 10 首歌，
// 带上 os / appver 才会返回完整歌单。
const CLIENT_COOKIE = { os: 'pc', appver: '2.9.7' };

// 主进程在 rawLrc 与 translation 同时为空时会返回 null，
// 渲染层随后读取 null.rawLrc 抛错，故用占位歌词兜底。
const NO_LYRIC_LRC = '[00:00.00]暂无歌词';

const SEARCH_TYPE = {
    music: 1,
    album: 10,
    artist: 100,
    sheet: 1000,
    // 网易云没有开放歌词检索接口，退化为歌曲检索，
    // 选中后由 getLyric 按歌曲 id 取回歌词
    lyric: 1,
};

const OFFICIAL_CHART_IDS = ['19723756', '3779629', '2884035', '3778678'];

/**
 * 歌单分类，分组与分类名取自 music.163.com/discover/playlist 的官方分类栏，
 * 全部为实测有效、且各自返回独立结果的分类名。
 *
 * 这块能力原先在另一个插件（网易热门）里，与本插件查的是同一份网易云数据，
 * 合并过来之后搜索页只留一个网易云来源。
 */
const SHEET_PAGE_SIZE = 50;

const TAG_GROUPS = [
    {
        title: '语种',
        data: ['华语', '欧美', '日韩', '日语', '韩语', '粤语'],
    },
    {
        title: '风格',
        data: [
            '流行', '摇滚', '民谣', '电子', '轻音乐', '古典', '乡村',
            '说唱', '爵士', '金属', '朋克', '拉丁',
        ],
    },
    {
        title: '场景',
        data: [
            '夜晚', '学习', '工作', '午休', '下午茶', '地铁',
            '驾车', '散步', '旅行', '酒吧', '运动',
        ],
    },
    {
        title: '情感',
        data: ['伤感', '快乐', '孤独', '思念', '治愈', '安静'],
    },
    {
        title: '主题',
        data: ['经典', '影视原声', '游戏', 'ACG', '儿童'],
    },
];

// 网易云没有「日韩」这个分类，接口只认单个官方分类名，
// 多值（如 cat=日语,韩语）会被当成无效分类返回无关结果，
// 因此这里合并「日语」「韩语」两个官方分类自行实现
const COMPOSITE_TAGS = {
    日韩: ['日语', '韩语'],
};

const PINNED_TAGS = ['华语', '流行', '摇滚', '民谣', '电子'];

/**
 * 酷狗兜底通道。
 *
 * 网易云检索是**按 IP 分级风控**的：境内 IP 一路通，境外 IP（网页版服务端在
 * 新加坡）经常四个引擎全被挡成 code=-462，歌单 / 专辑 / 歌手三个标签页就全空。
 *
 * 所以这三个类型都加一条酷狗兜底：网易云官方 → 酷狗，
 * 第一个有结果的来源说了算。歌单 id 带 `kg:` 前缀，取链与歌词按前缀分发。
 */
const KG_SHEET_SEARCH_API = 'https://mobileservice.kugou.com/api/v3/search/special';
const KG_SHEET_SONG_API = 'https://mobileservice.kugou.com/api/v5/special/song';
const KG_ALBUM_SEARCH_API = 'https://mobileservice.kugou.com/api/v3/search/album';
const KG_ALBUM_SONG_API = 'https://mobileservice.kugou.com/api/v3/album/song';
const KG_SINGER_SEARCH_API = 'https://mobileservice.kugou.com/api/v3/search/singer';
const KG_SINGER_INFO_API = 'https://mobileservice.kugou.com/api/v3/singer/info';
const KG_SINGER_SONG_API = 'https://mobileservice.kugou.com/api/v3/singer/song';
const KG_PLAY_API = 'https://m.kugou.com/app/i/getSongInfo.php';
const KG_ID_PREFIX = 'kg:';
/** 被酷狗限流（errcode=1002）后，等多久再重试 */
const KG_RETRY_DELAY = 1500;

/**
 * 由体积与码率算出音源的真实时长（秒）。
 *
 * 各平台的取链接口都会给出这两个数字，算出来的时长就是音频的实际长度 ——
 * 而条目上写的时长常常是整首歌的长度（4:35），实际给的只有 30 秒试听。
 *
 * @param size 字节
 * @param kbps 码率（**千比特/秒**）
 *
 * 注意码率单位两个平台不一样：网易云的 `br` 是比特/秒（128000），
 * 酷狗的 `bitRate` 是千比特/秒（128）—— 传错单位会差出一千倍。
 */
/**
 * 清洗翻译字段：剔除「只有时间戳、没有文字」的部分。
 *
 * 网易云对**没有翻译**的歌也会返回 tlyric —— 里面只有时间戳、没有文字。
 * 直接拿它当译文会把歌误判成「已经是双语」，
 * 应用侧的自动匹配于是直接退出，再也找不到真正的双语版本。
 */
function cleanTranslation(translation) {
    const raw = String(translation || '');
    if (!raw.trim()) {
        return '';
    }
    const kept = raw.split(/\r?\n/).filter((line) => {
        const text = line
            .replace(/\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/g, '')
            .replace(/^\[[a-z]+:.*\]$/i, '')
            .trim();
        return !!text;
    });
    return kept.length ? raw : '';
}

function estimateDurationFromSize(size, kbps) {
    if (!Number.isFinite(size) || !Number.isFinite(kbps) || size <= 0 || kbps <= 0) {
        return 0;
    }
    return Math.round((size * 8) / (kbps * 1000));
}

const GLOBAL_CHART_KEYWORDS = [
    'Billboard',
    'Oricon',
    'NRJ',
    'Beatport',
    'UK排行榜',
    '韩语榜',
    '日语榜',
    '俄语榜',
    '越南语榜',
    '泰语榜',
    '俄罗斯',
    '欧美',
    'R&B',
    '全球说唱',
];


/* ---------------------------- 跨源歌词兜底 ---------------------------- */

// 网易云没有收录这首歌、或这首歌没有歌词时，改从 QQ 音乐与 LRCLIB 取词
const FALLBACK_TIMEOUT = 6000;
/** LRCLIB 常年不稳定，给它更短的超时，别拖累整体取词速度 */
const LRCLIB_TIMEOUT = 3000;

/** QQ 音乐取流接口（落月 API），按 songmid 换直链 */
const QQ_LINK_API = 'https://api.vkeys.cn/music/tencent/song/link';
/** QQ 音乐的老检索接口（境内好用，境外恒空） */
const QQ_SEARCH_API = 'https://c.y.qq.com/soso/fcgi-bin/client_search_cp';
/** QQ 音乐的联想检索接口（境外可用，直接给 songmid） */
const QQ_SMARTBOX_API = 'https://c.y.qq.com/splcloud/fcgi-bin/smartbox_new.fcg';
/**
 * QQ 取流的音质档位：2=48k 3=96k 4=191k 6=128k 7=189k(ogg) 8=320k 9=338k(ogg) 10=flac
 * 有些歌只发了高音质、没有 128k 档，所以 standard 里补上 8/7 兜住
 */
const QQ_QUALITY_CHAIN = {
    low: [3, 2, 4],
    standard: [6, 3, 8, 7],
    high: [8, 7, 6],
    super: [10, 11, 9, 8],
};

// 归一化歌名 / 歌手：去掉大小写、空白与标点
function fallbackKey(text) {
    return String(text || '')
        .toLowerCase()
        .replace(/[\s·・\-_~,，。!！?？'"“”]/g, '');
}

// 去掉括号里的修饰（Live / DJ版 / 官方版…）
function fallbackLooseKey(text) {
    return fallbackKey(text).replace(/[（(\[【《][^）)\]】》]*[）)\]】》]/g, '');
}

/** 带时间轴的行数，带时间轴的歌词才用得上 */
function countLyricTimedLines(lrc) {
    return String(lrc || '')
        .split(/\r?\n/)
        .filter((line) => /\[\d{1,3}:\d{1,2}([.:]\d{1,3})?\]/.test(line))
        .length;
}

/** 至少两行带时间轴、且不是「暂无歌词」才算有用的歌词 */
function isUsableLyric(lrc) {
    if (countLyricTimedLines(lrc) < 2) {
        return false;
    }
    return !/暂无(歌词|字幕)|歌词不存在|no\s*lyrics?/i.test(lrc);
}

/** 歌名与歌手都对得上才算命中，歌名完全一致优先于带修饰的版本 */
function songMatchScore(candidateTitle, candidateArtist, title, artist) {
    const ct = fallbackKey(candidateTitle);
    const nt = fallbackKey(title);
    if (!ct || !nt) {
        return 0;
    }
    let score = 0;
    if (ct === nt) {
        score += 4;
    } else if (fallbackLooseKey(candidateTitle) === fallbackLooseKey(title)) {
        score += 3;
    } else if (fallbackLooseKey(candidateTitle).includes(fallbackLooseKey(title))) {
        score += 1;
    }
    const ca = fallbackKey(candidateArtist);
    const na = fallbackKey(artist);
    if (na && ca) {
        if (ca === na) {
            score += 3;
        } else if (ca.includes(na) || na.includes(ca)) {
            score += 2;
        }
    }
    return score;
}

async function fallbackGet(url, params, headers, timeout) {
    const response = await axios.get(url, {
        params: params || {},
        headers: { 'user-agent': USER_AGENT, ...(headers || {}) },
        timeout: timeout || FALLBACK_TIMEOUT,
    });
    return response.data;
}

/** 在 QQ 音乐里按歌名找原唱并取回歌词 */
/**
 * 在 QQ 音乐里按「歌名 + 歌手」检索候选，按匹配度从高到低排。
 * 歌词兜底与音源兜底共用这一份检索结果。
 *
 * ## 两个接口的分工
 *
 * - `client_search_cp`：老接口，分页多、结果全，**境内首选**；
 *   但它在境外（Render 新加坡节点）恒返回空列表。
 * - `smartbox_new.fcg`：联想接口，结果少（一般 1~3 条）但**境外可用**，
 *   而且直接给 `mid`（songmid），正是取流接口要的东西。
 *   「完整版搜索」插件的 QQ 专辑检索用的就是它，线上实测境外能出结果。
 *
 * 所以老接口拿不到东西时，一律退到 smartbox 兜底。
 */
async function searchQQSongsByName(title, artist) {
    const query = [title, artist].filter(Boolean).join(' ').trim();
    if (!query) {
        return [];
    }
    const candidates = [];

    const legacy = await fallbackGet(
        QQ_SEARCH_API,
        { p: 1, n: 10, w: query, format: 'json' },
        { referer: 'https://y.qq.com/' },
    ).catch(() => null);
    for (const song of legacy?.data?.song?.list || []) {
        const singer = (song.singer || [])
            .map((item) => item && item.name)
            .filter(Boolean)
            .join(' / ');
        candidates.push({
            songmid: song.soundmid || song.songmid,
            songname: song.songname || '',
            singer,
        });
    }

    if (!candidates.length) {
        // 联想接口用「歌名 + 歌手」命中不了时，再只用歌名试一次
        for (const key of [...new Set([query, String(title || '').trim()].filter(Boolean))]) {
            const smart = await fallbackGet(
                QQ_SMARTBOX_API,
                { key, format: 'json', inCharset: 'utf8', outCharset: 'utf-8' },
                { referer: 'https://y.qq.com/' },
            ).catch(() => null);
            for (const item of smart?.data?.song?.itemlist || []) {
                candidates.push({
                    songmid: item.mid,
                    songname: item.name || '',
                    singer: item.singer || '',
                });
            }
            if (candidates.length) {
                break;
            }
        }
    }

    return candidates
        .filter((item) => item.songmid)
        .map((item) => ({
            songmid: item.songmid,
            score: songMatchScore(item.songname, item.singer, title, artist),
        }))
        .sort((a, b) => b.score - a.score);
}

/**
 * 按歌名去 QQ 音乐取直链。
 *
 * 酷狗的付费曲 / 失效 hash 在 playInfo 上只会拿到 status=0，
 * 这时按同名歌去 QQ 音乐找一份能播的，匹配度要求与歌词兜底一致。
 */
async function fetchQQSourceByName(title, artist, quality) {
    const ranked = await searchQQSongsByName(title, artist);
    const chain = QQ_QUALITY_CHAIN[quality] || QQ_QUALITY_CHAIN.standard;
    for (const item of ranked.slice(0, 2)) {
        // 歌名与歌手都对不上的候选直接跳过
        if (item.score < 4) {
            break;
        }
        for (const level of chain) {
            const data = await fallbackGet(
                QQ_LINK_API,
                { mid: item.songmid, quality: level },
                { referer: 'https://y.qq.com/' },
            ).catch(() => null);
            const url = data && Number(data.code) === 0 ? data.data?.url : '';
            if (url) {
                return { url: toHttps(url), level };
            }
        }
    }
    return null;
}

async function fetchQQLyricByName(title, artist) {
    const ranked = await searchQQSongsByName(title, artist);
    const results = [];
    for (const item of ranked.slice(0, 2)) {
        // 歌名与歌手都对不上的候选直接跳过
        if (item.score < 4) {
            break;
        }
        try {
            const lyric = await fallbackGet(
                'https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg',
                { songmid: item.songmid, format: 'json', nobase64: 1, g_tk: 5381 },
                { referer: 'https://y.qq.com/' },
            );
            if (Number(lyric && lyric.code) === 0 && lyric && lyric.lyric) {
                results.push({
                    rawLrc: lyric.lyric,
                    translation: lyric.trans || '',
                    match: item.score,
                });
            }
        } catch (e) {
            // 这条取不到就试下一条
        }
    }
    return results;
}

/** LRCLIB 只能按「歌名 + 歌手」取词 */
async function fetchLrclibLyricByName(title, artist) {
    if (!title) {
        return [];
    }
    try {
        const data = await fallbackGet(
            'https://lrclib.net/api/get',
            { track_name: title, artist_name: artist || '' },
            { referer: 'https://lrclib.net/' },
            LRCLIB_TIMEOUT,
        );
        const rawLrc = (data && (data.syncedLyrics || data.plainLyrics)) || '';
        if (rawLrc) {
            // 按歌名与歌手精确取回的，匹配度按满计算
            return [{ rawLrc, translation: '', match: 7 }];
        }
    } catch (e) {
        // 取不到就当没有
    }
    return [];
}

/** 歌词里出现大量非常用字符，说明这份歌词的编码不对 */
function garbledRatio(lrc) {
    const chars = String(lrc || '').replace(/\s/g, '');
    if (!chars) {
        return 0;
    }
    let bad = 0;
    for (const ch of chars) {
        const code = ch.codePointAt(0);
        const normal =
            code < 128 ||
            (code >= 0x4e00 && code <= 0x9fff) ||
            (code >= 0x3000 && code <= 0x303f) ||
            (code >= 0xff00 && code <= 0xffef) ||
            (code >= 0x2010 && code <= 0x206f);
        if (!normal) {
            bad += 1;
        }
    }
    return bad / chars.length;
}

/** 去掉 [ti:] [ar:] 这类头部信息，坏编码时它们会显示成乱码 */
function cleanLyricHeader(lrc) {
    return String(lrc || '')
        .split(/\r?\n/)
        .filter((line) => !/^\s*\[(ti|ar|al|by)\s*:/i.test(line))
        .join('\n');
}

/**
 * 挑一份最好的歌词：
 * 先看是不是同一首歌（匹配度），再看歌词本身是否完整。
 * 只按行数挑会选到 DJ 版、变速版这类行数更多却不是原版的歌词
 */
function pickBestLyric(list) {
    let best = null;
    let bestScore = -1;
    (list || []).forEach((item) => {
        if (!item || !isUsableLyric(item.rawLrc)) {
            return;
        }
        let score = (item.match || 0) * 100;
        score += Math.min(countLyricTimedLines(item.rawLrc), 60);
        if (item.translation && item.translation.trim()) {
            score += 25;
        }
        score -= Math.round(garbledRatio(item.rawLrc) * 100);
        if (score > bestScore) {
            bestScore = score;
            best = {
                rawLrc: cleanLyricHeader(item.rawLrc),
                translation: item.translation || '',
            };
        }
    });
    return best;
}

/** 网易云没有歌词时的跨源兜底：先用 QQ，QQ 没有再用 LRCLIB */
async function fetchFallbackLyric(title, artist) {
    if (!title) {
        return null;
    }
    const qqResults = await fetchQQLyricByName(title, artist).catch(() => []);
    const fromQQ = pickBestLyric(qqResults);
    if (fromQQ) {
        return fromQQ;
    }
    const lrclibResults = await fetchLrclibLyricByName(title, artist).catch(() => []);
    return pickBestLyric(lrclibResults);
}

/** 关联歌词后拿不到歌名时，用网易云的详情接口反查 */
async function resolveSongName(musicItem) {
    let title = String((musicItem && musicItem.title) || '').trim();
    let artist = String((musicItem && musicItem.artist) || '').trim();
    if ((title && artist) || !(musicItem && musicItem.id)) {
        return { title, artist };
    }
    try {
        const data = await request('/api/song/detail', {
            ids: '[' + musicItem.id + ']',
        });
        const song = (data && data.songs && data.songs[0]) || null;
        if (song) {
            title = title || song.name || '';
            artist = artist || pickArtistName(song);
        }
    } catch (e) {
        // 反查不到就用现有信息
    }
    return { title, artist };
}

function toHttps(url) {
    return typeof url === 'string' ? url.replace(/^http:\/\//, 'https://') : url;
}

function getUserVariables() {
    try {
        return env.getUserVariables() || {};
    } catch (e) {
        return {};
    }
}

/**
 * 宿主给的 env 对象。
 *
 * 插件里的 `process.env` 指的就是它（宿主把 `env` 同时传给了 process.env），
 * 里面没有真正的环境变量，只有 os / appVersion / lang / webServerPort 这些。
 */
function getEnv() {
    try {
        return env || {};
    } catch (e) {
        return {};
    }
}

function buildCookie() {
    const raw = String(getUserVariables().cookie || '').trim();
    const map = new Map();
    raw.split(';').forEach((part) => {
        const text = part.trim();
        if (!text) {
            return;
        }
        const index = text.indexOf('=');
        if (index > 0) {
            map.set(text.slice(0, index).trim(), text.slice(index + 1).trim());
        }
    });
    Object.keys(CLIENT_COOKIE).forEach((key) => {
        if (!map.has(key)) {
            map.set(key, CLIENT_COOKIE[key]);
        }
    });
    return Array.from(map.entries())
        .map((entry) => `${entry[0]}=${entry[1]}`)
        .join('; ');
}

function buildHeaders() {
    return {
        'user-agent': USER_AGENT,
        referer: 'https://music.163.com/',
        origin: 'https://music.163.com',
        cookie: buildCookie(),
    };
}

async function request(path, params) {
    const response = await axios.get(API_HOST + path, {
        params: params || {},
        headers: buildHeaders(),
        timeout: 15000,
    });
    return response.data;
}

// 多个搜索引擎互为备份：网易云对单个接口的风控是独立的，
// 一个被拦（405 操作频繁 / -462）时其余的仍然能返回结果。
// search/get 与 cloudsearch/pc 实测稳定，search/pc 与 search/get/web 波动大，只作兜底。
const SEARCH_ENGINES = [
    { name: 'search/get', path: '/api/search/get' },
    { name: 'cloudsearch/pc', path: '/api/cloudsearch/pc' },
];

const FALLBACK_SEARCH_ENGINES = [
    { name: 'search/pc', path: '/api/search/pc' },
    { name: 'search/get/web', path: '/api/search/get/web' },
];

async function searchByEngine(engine, query, type, limit, offset) {
    try {
        const params = { s: query, type, offset, limit };
        if (engine.path === '/api/search/get/web') {
            params.csrf_token = '';
            params.total = true;
        }
        const data = await request(engine.path, params);
        const result = data?.result;
        if (!result) {
            return {
                ok: false,
                engine: engine.name,
                message: data?.msg || `code=${data?.code}`,
            };
        }
        return { ok: true, engine: engine.name, result };
    } catch (e) {
        return { ok: false, engine: engine.name, message: e?.message || String(e) };
    }
}

// 合并多引擎结果：同 id 只留一条，计数取最大值
function mergeSearchResult(target, source) {
    Object.keys(source || {}).forEach((key) => {
        const value = source[key];
        if (Array.isArray(value)) {
            const seen = new Set((target[key] || []).map((item) => String(item?.id)));
            const merged = (target[key] || []).slice();
            value.forEach((item) => {
                const id = String(item?.id);
                if (!seen.has(id)) {
                    seen.add(id);
                    merged.push(item);
                }
            });
            target[key] = merged;
        } else if (typeof value === 'number') {
            target[key] = Math.max(target[key] || 0, value);
        } else if (target[key] === undefined) {
            target[key] = value;
        }
    });
    return target;
}

async function searchMulti(query, type, limit, offset) {
    const merged = {};
    const errors = [];
    let primaryOk = 0;

    const primary = await Promise.all(
        SEARCH_ENGINES.map((engine) =>
            searchByEngine(engine, query, type, limit, offset),
        ),
    );
    for (const item of primary) {
        if (!item.ok) {
            errors.push(`${item.engine}: ${item.message}`);
            continue;
        }
        primaryOk += 1;
        mergeSearchResult(merged, item.result);
    }

    if (!primaryOk) {
        const fallback = await Promise.all(
            FALLBACK_SEARCH_ENGINES.map((engine) =>
                searchByEngine(engine, query, type, limit, offset),
            ),
        );
        for (const item of fallback) {
            if (!item.ok) {
                errors.push(`${item.engine}: ${item.message}`);
                continue;
            }
            mergeSearchResult(merged, item.result);
        }
    }

    return {
        result: merged,
        errors,
        allFailed: !primaryOk && errors.length > 0,
    };
}

function pickArtistName(song) {
    const artists = song.ar || song.artists || [];
    if (Array.isArray(artists)) {
        return artists
            .map((item) => (typeof item === 'string' ? item : item?.name))
            .filter(Boolean)
            .join(' / ');
    }
    return artists?.name || '';
}

function toMusicItem(song) {
    if (!song || !song.id) {
        return null;
    }
    const album = song.al || song.album || {};
    const duration = song.duration ?? song.dt ?? song.dur ?? 0;
    return {
        id: String(song.id),
        platform: PLATFORM,
        title: song.name || '未知歌曲',
        artist: pickArtistName(song) || '未知歌手',
        album: album.name || '',
        artwork: toHttps(album.picUrl || album.blurPicUrl || ''),
        duration: Math.round(Number(duration) / 1000),
    };
}

function toSheetItem(playlist) {
    if (!playlist || !playlist.id) {
        return null;
    }
    return {
        id: String(playlist.id),
        platform: PLATFORM,
        title: playlist.name || '',
        artist: playlist.creator?.nickname || '',
        description: playlist.description || '',
        artwork: toHttps(playlist.coverImgUrl || playlist.picUrl || ''),
        playCount: playlist.playCount ?? playlist.subscribedCount ?? 0,
        trackCount: playlist.trackCount ?? 0,
        createAt: playlist.createTime ?? playlist.updateTime ?? 0,
    };
}

function toAlbumItem(album) {
    if (!album || !album.id) {
        return null;
    }
    return {
        id: String(album.id),
        platform: PLATFORM,
        title: album.name || '',
        artist: album.artist?.name || album.alias?.[0] || '',
        album: album.name || '',
        artwork: toHttps(album.picUrl || album.blurPicUrl || ''),
        description: album.description || album.briefDesc || '',
        createAt: album.publishTime ?? 0,
    };
}

function toArtistItem(artist) {
    if (!artist || !artist.id) {
        return null;
    }
    const avatar = toHttps(artist.picUrl || artist.img1v1Url || '');
    return {
        id: String(artist.id),
        platform: PLATFORM,
        // 歌手卡片读的是 name / avatar，老字段 title / artwork 也一并给上
        name: artist.name || '',
        avatar,
        title: artist.name || '',
        artist: (artist.alias || []).join(' / ') || artist.name || '',
        artwork: avatar,
        worksNum: artist.musicSize ?? 0,
    };
}

function toMusicList(tracks) {
    return (tracks || []).map(toMusicItem).filter(Boolean);
}

function pickPlaylist(detail) {
    return detail?.result || detail?.playlist || {};
}

async function fetchPlaylistDetail(id) {
    const detail = await request('/api/playlist/detail', { id: String(id) });
    return pickPlaylist(detail);
}

// 合并分类：接口不支持多分类查询，只能分别取各官方分类再交错合并
async function fetchCompositeSheets(cats, page) {
    const current = Math.max(1, Number(page) || 1);
    const perCatLimit = Math.ceil(SHEET_PAGE_SIZE / cats.length);
    const offset = (current - 1) * perCatLimit;
    const results = await Promise.all(
        cats.map((cat) =>
            request('/api/playlist/list', {
                order: 'hot',
                limit: perCatLimit,
                offset,
                cat,
            }),
        ),
    );
    const lists = results.map((result) => result?.playlists || []);
    const merged = [];
    const seen = new Set();
    const longest = Math.max(...lists.map((list) => list.length));
    for (let i = 0; i < longest; i++) {
        for (const list of lists) {
            const playlist = list[i];
            if (!playlist?.id) {
                continue;
            }
            const id = String(playlist.id);
            if (seen.has(id)) {
                continue;
            }
            seen.add(id);
            merged.push(playlist);
        }
    }
    const isEnd = results.every((result, index) => {
        const total = Number(result?.total) || 0;
        return lists[index].length === 0 || offset + lists[index].length >= total;
    });
    return {
        data: merged.map(toSheetItem).filter(Boolean),
        isEnd,
    };
}

function paginate(list, page, pageSize) {
    const current = Math.max(1, Number(page) || 1);
    const start = (current - 1) * pageSize;
    return {
        musicList: list.slice(start, start + pageSize),
        isEnd: start + pageSize >= list.length,
    };
}

function extractSongId(input) {
    const text = String(input || '').trim();
    if (!text) {
        return null;
    }
    if (/^\d+$/.test(text)) {
        return text;
    }
    const queryMatch = text.match(/[?&]id=(\d+)/);
    if (queryMatch) {
        return queryMatch[1];
    }
    const pathMatch = text.match(/music\.163\.com\/(?:m\/)?song\/(\d+)/);
    return pathMatch ? pathMatch[1] : null;
}

function extractResourceId(input) {
    const text = String(input || '').trim();
    if (!text) {
        return null;
    }
    if (/^\d+$/.test(text)) {
        return { type: 'playlist', id: text };
    }
    const idMatch = text.match(/[?&]id=(\d+)/);
    if (!idMatch) {
        const pathMatch = text.match(/music\.163\.com\/(?:m\/)?(\w+)\/?(\d+)/);
        if (pathMatch) {
            return { type: pathMatch[1], id: pathMatch[2] };
        }
        return null;
    }
    if (/\/song\/?$/.test(text.split('?')[0]) || /\/song\/\d+/.test(text)) {
        return { type: 'song', id: idMatch[1] };
    }
    return { type: 'playlist', id: idMatch[1] };
}

/* ---------------------------- 酷狗兜底通道 ---------------------------- */

/** 带超时的 JSON 请求 */
async function getJson(url, params, headers, timeout) {
    const response = await axios.get(url, {
        params: params || {},
        headers: { 'user-agent': USER_AGENT, ...(headers || {}) },
        timeout: timeout || 12000,
    });
    return response?.data;
}

/**
 * 条目来自哪个平台。
 *
 * 纯数字是网易云，`kg:` 前缀是酷狗兜底通道。
 */
function parseMediaId(id) {
    const text = String(id ?? '').trim();
    if (text.startsWith(KG_ID_PREFIX)) {
        return { source: 'kg', nativeId: text.slice(KG_ID_PREFIX.length) };
    }
    return { source: 'ne', nativeId: text };
}

/** 酷狗的图片地址里带 {size} 占位 */
function toKgImage(url, size = 400) {
    if (!url) {
        return '';
    }
    return String(url).replace(/\{size\}/g, String(size)).replace(/^http:\/\//, 'https://');
}

/** 酷狗的歌单条目 */
function toKgSheetItem(item) {
    if (!item || !item.specialid) {
        return null;
    }
    return {
        id: KG_ID_PREFIX + String(item.specialid),
        platform: PLATFORM,
        // specialname 才是歌单名，nickname 是创建者昵称
        title: item.specialname || item.nickname || '',
        // 酷狗的歌单不一定有创建者，没有就标出来源平台，别让人以为是网易云的
        artist: item.nickname || '酷狗音乐',
        description: String(item.intro || '').trim(),
        artwork: toKgImage(item.imgurl),
        worksNum: Number(item.songcount) || 0,
        playCount: Number(item.playcount) || Number(item.collectcount) || 0,
        createAt: item.publishtime
            ? Date.parse(String(item.publishtime).replace(/-/g, '/'))
            : undefined,
    };
}

/** 酷狗的专辑条目 */
function toKgAlbumItem(item) {
    if (!item || !item.albumid) {
        return null;
    }
    return {
        id: KG_ID_PREFIX + String(item.albumid),
        platform: PLATFORM,
        title: item.albumname || '',
        artist: item.singername || '酷狗音乐',
        album: item.albumname || '',
        description: String(item.intro || '').trim(),
        artwork: toKgImage(item.imgurl),
        worksNum: Number(item.songcount) || 0,
        createAt: item.publishtime
            ? Date.parse(String(item.publishtime).replace(/-/g, '/'))
            : undefined,
    };
}

/** 酷狗详情接口里的歌曲只有 `filename`（"歌手 - 歌名"） */
function toKgMusicItem(song) {
    if (!song || !song.hash) {
        return null;
    }
    const filename = String(song.filename || '');
    const parts = filename.split(' - ');
    const artist = parts.length > 1 ? parts[0].trim() : '';
    const title = parts.length > 1
        ? parts.slice(1).join(' - ').trim()
        : filename.trim();
    return {
        id: KG_ID_PREFIX + String(song.hash),
        platform: PLATFORM,
        title: title || song.songname || '未知歌曲',
        artist: artist || song.singername || '未知歌手',
        album: song.album_name || song.albumname || '',
        artwork: toKgImage(song.imgurl || song.album_img),
        duration: Math.round(Number(song.duration) || 0),
    };
}

/** 酷狗的歌手条目 */
function toKgArtistItem(item) {
    if (!item || !item.singerid) {
        return null;
    }
    return {
        id: KG_ID_PREFIX + String(item.singerid),
        platform: PLATFORM,
        name: item.singername || '',
        avatar: toKgImage(item.imgurl),
        title: item.singername || '',
        artist: item.singername || '',
        artwork: toKgImage(item.imgurl),
        worksNum: Number(item.songcount) || 0,
        description: String(item.profile || item.intro || '').trim(),
    };
}

/** 歌手检索只给名字与 id，头像与简介要从详情接口补 */
async function enrichKgArtists(list) {
    const enriched = [];
    // 分批并发，别一次性打十几个请求把酷狗接口打限流
    const batchSize = 5;
    for (let i = 0; i < list.length; i += batchSize) {
        const batch = list.slice(i, i + batchSize);
        const items = await Promise.all(
            batch.map(async (item) => {
                const data = await getJson(
                    KG_SINGER_INFO_API,
                    { singerid: String(item.singerid) },
                    { referer: 'https://www.kugou.com/' },
                ).catch(() => null);
                const info = data?.data;
                if (!info) {
                    return item;
                }
                return {
                    ...item,
                    imgurl: info.imgurl || item.imgurl,
                    songcount: info.songcount || item.songcount,
                    profile: info.profile || item.profile,
                };
            }),
        );
        enriched.push(...items);
    }
    return enriched.map(toKgArtistItem).filter(Boolean);
}

/**
 * 酷狗兜底检索：专辑 / 歌手 / 歌单。
 *
 * 只在网易云官方一个结果都没有时才跑（境内 IP 基本不会走到这里）。
 */
async function searchKugouMedia(query, type, page) {
    const current = Math.max(1, Number(page) || 1);
    const params = { keyword: query, page: current, pagesize: SEARCH_PAGE_SIZE };
    if (type === 'album') {
        const data = await getJson(KG_ALBUM_SEARCH_API, params, {
            referer: 'https://www.kugou.com/',
        }).catch(() => null);
        return {
            data: (data?.data?.info || []).map(toKgAlbumItem).filter(Boolean),
            total: Number(data?.data?.total) || 0,
        };
    }
    if (type === 'artist') {
        const data = await getJson(KG_SINGER_SEARCH_API, params, {
            referer: 'https://www.kugou.com/',
        }).catch(() => null);
        const raw = (Array.isArray(data?.data) ? data.data : []).filter((item) => item?.singerid);
        return {
            data: await enrichKgArtists(raw),
            total: raw.length,
        };
    }
    const data = await getJson(KG_SHEET_SEARCH_API, params, {
        referer: 'https://www.kugou.com/',
    }).catch(() => null);
    return {
        data: (data?.data?.info || []).map(toKgSheetItem).filter(Boolean),
        total: Number(data?.data?.total) || 0,
    };
}

/** 酷狗歌单 / 专辑的曲目 */
async function fetchKugouTracks(url, params) {
    const data = await getJson(url, params, { referer: 'https://www.kugou.com/' }).catch(
        () => null,
    );
    return (data?.data?.info || []).map(toKgMusicItem).filter(Boolean);
}

/**
 * 酷狗取流：hash 换直链。
 *
 * ## 这里踩过的坑（重要，别改回去）
 *
 * 最早写成「几种请求姿势挨个试」，一次取链要连打 4~5 个请求。
 * 酷狗对同一出口 IP 的请求频率很敏感，连打之后会返回
 * `errcode=1002（您操作太频繁了，请稍后再试）`，
 * 结果**反而把本来能取到的直链也弄没了**。
 *
 * 事后在境内、境外各测了一轮同一个 hash，结论是：
 *
 * | hash | 境内直连 | 境外直连 |
 * | --- | --- | --- |
 * | 免费曲 `5bab14e...` | `status=1` + sharefs 直链 | `status=1` + sharefs 直链 |
 * | 付费曲 `A6049AB...`（周杰伦《反方向的钟》） | `status=0, error=需要付费` | `status=0, error=需要付费` |
 *
 * 也就是说**境外并没有被特殊对待**，「需要付费」是正常答案而不是错误，
 * 之前的 1002 是自己打出来的。
 *
 * 所以正确做法是：问一次，看清楚答案再决定下一步。
 *
 * - `status=1` → 有直链，直接用；
 * - `status=0` → 这首在酷狗是付费曲，**立刻**转 QQ 音乐同名取流；
 *   换个姿势再问一遍，答案只会是一样的，还白白多打一次请求；
 * - `errcode=1002` → 临时风控，等一会儿重试一次；
 * - 网络异常 → 换一种请求姿势试一次。
 */
async function fetchKugouSource(hash) {
    if (!hash) {
        return null;
    }
    const url = `${KG_PLAY_API}?cmd=playInfo&hash=${encodeURIComponent(String(hash))}`;
    const referer = 'https://www.kugou.com/';

    const shapes = [
        {
            name: 'axios',
            run: () =>
                axios.get(KG_PLAY_API, {
                    params: { cmd: 'playInfo', hash: String(hash) },
                    headers: { 'user-agent': USER_AGENT, referer },
                    timeout: 10000,
                }),
        },
        {
            name: '原生 fetch',
            run: async () => {
                if (typeof fetch !== 'function') {
                    throw new Error('no global fetch');
                }
                const res = await fetch(url, {
                    headers: { 'user-agent': USER_AGENT, referer },
                });
                return { data: await res.json() };
            },
        },
    ];

    /** 从 playInfo 的响应里挑出直链 */
    const pickUrl = (data) =>
        data?.url || (Array.isArray(data?.backup_url) ? data.backup_url[0] : '') || '';

    /**
     * playInfo 还会给出体积与码率，能算出音源的真实时长。
     * 回传上去，应用层立刻就能判断「这条其实只有 30 秒试听」。
     * 酷狗的 bitRate 是千比特/秒，直接就能用。
     */
    const pickDuration = (data) =>
        estimateDurationFromSize(
            Number(data?.fileSize || 0),
            Number(data?.bitRate || 0),
        );

    let rateLimited = false;
    for (const shape of shapes) {
        let data = null;
        try {
            const res = await shape.run();
            data = res?.data ?? res;
        } catch (e) {
            // 这一姿势没打通（超时 / 连接失败），换下一种
            continue;
        }
        if (!data) {
            continue;
        }
        if (Number(data.errcode) === 1002) {
            // 临时风控：整台机器的出口 IP 都被限了，换姿势也没用
            rateLimited = true;
            break;
        }
        if (Number(data.status) !== 1) {
            // 付费曲 / hash 失效：答案已经明确，不用再问
            return null;
        }
        const playUrl = pickUrl(data);
        if (playUrl) {
            const realDuration = pickDuration(data);
            return {
                url: playUrl,
                ...(realDuration > 0 ? {duration: realDuration} : {}),
            };
        }
        return null;
    }

    // 被限流了：等一会儿再试一次，别把窗口越撞越紧
    if (rateLimited) {
        await new Promise((resolve) => setTimeout(resolve, KG_RETRY_DELAY));
        try {
            const res = await shapes[0].run();
            const data = res?.data ?? res;
            if (data && Number(data.status) === 1) {
                const playUrl = pickUrl(data);
                if (playUrl) {
                    const realDuration = pickDuration(data);
                    return {
                        url: playUrl,
                        ...(realDuration > 0 ? {duration: realDuration} : {}),
                    };
                }
            }
        } catch (e) {
            // 继续往下走
        }
    }

    // 直连实在拿不到时（网页版服务端在海外），改走服务端自带的转发口
    const viaProxy = await fetchViaServerProxy(url, referer);
    if (viaProxy && Number(viaProxy.status) === 1) {
        const playUrl = pickUrl(viaProxy);
        if (playUrl) {
            const realDuration = pickDuration(viaProxy);
            return {
                url: playUrl,
                ...(realDuration > 0 ? {duration: realDuration} : {}),
            };
        }
    }
    return null;
}

/**
 * 走网页服务端自己的转发口（`/api/proxy`）。
 *
 * 桌面版没有这个端口（宿主给的 `env.webServerPort` 是空串），直接跳过；
 * 网页版服务端在海外，直连酷狗这类接口会被风控挡成 1002，
 * 但它自己的转发口能拿到结果。
 *
 * 注意端口要从 `env` 拿：插件里的 `process.env` 是宿主给的 `env` 对象，
 * 里面没有环境变量。
 */
async function fetchViaServerProxy(url, referer) {
    const port = String(getEnv().webServerPort || '').trim();
    if (!port) {
        return null;
    }
    try {
        const headers = JSON.stringify({ 'user-agent': USER_AGENT, referer });
        const res = await fetch(
            `http://127.0.0.1:${port}/api/proxy?url=${encodeURIComponent(url)}` +
                `&method=GET&headers=${encodeURIComponent(headers)}`,
        );
        if (!res.ok) {
            return null;
        }
        return await res.json();
    } catch (e) {
        return null;
    }
}

module.exports = {
    platform: PLATFORM,
    // platform 是数据键，改名会让历史条目对不上；界面显示用这个名字
    displayName: '网易音乐',
    description:
        '网易云音乐：排行榜、热门歌单分类浏览、专辑 / 歌手 / 歌单检索、在线播放与歌词；网易云检索被风控挡住时，专辑 / 歌手 / 歌单会自动退回酷狗，酷狗拿不到音源的曲目再按同名去 QQ 音乐取流',
    version: '1.7.0',
    author: 'BaiduDock',
    module: '榜单',
    defaultSearchType: 'music',
    // lyric 走歌曲检索（SEARCH_TYPE.lyric = 1），选中后由 getLyric 取回歌词
    supportedSearchType: ['music', 'album', 'artist', 'sheet', 'lyric'],
    // 关联歌词时一并存下歌名与歌手，网易云没有歌词时能据此去别的平台找
    primaryKey: ['title', 'artist'],
    hints: {
        importMusicSheet: [
            '支持网易云歌单链接、歌曲链接或纯 ID',
            '例如 https://music.163.com/playlist?id=3778678',
        ],
        importMusicItem: [
            '支持网易云歌曲链接或纯 ID',
            '例如 https://music.163.com/song?id=1962062993',
        ],
    },
    userVariables: [
        {
            key: 'cookie',
            name: 'Cookie',
            hint: '可选，网易云音乐 Cookie，登录后部分受限资源才可播放',
        },
        {
            key: 'maxQuality',
            name: '最高音质',
            hint: 'low / standard / high / super，默认为 super',
        },
    ],

    /** 热门歌单页的分类标签 */
    async getRecommendSheetTags() {
        return {
            pinned: PINNED_TAGS.map((title) => ({ id: title, title })),
            data: TAG_GROUPS.map((group) => ({
                title: group.title,
                data: group.data.map((title) => ({ id: title, title })),
            })),
        };
    },

    /** 按分类取热门歌单 */
    async getRecommendSheetsByTag(tag, page) {
        const current = Math.max(1, Number(page) || 1);
        const cat = String(tag?.id || '').trim();
        const composite = COMPOSITE_TAGS[cat];
        if (composite) {
            return fetchCompositeSheets(composite, current);
        }
        const offset = (current - 1) * SHEET_PAGE_SIZE;
        const params = {
            order: 'hot',
            limit: SHEET_PAGE_SIZE,
            offset,
        };
        if (cat) {
            params.cat = cat;
        }
        const data = await request('/api/playlist/list', params);
        const playlists = data?.playlists || [];
        const total = Number(data?.total) || 0;
        return {
            data: playlists.map(toSheetItem).filter(Boolean),
            isEnd: playlists.length === 0 || offset + playlists.length >= total,
        };
    },

    async getTopLists() {
        const data = await request('/api/toplist');
        const list = data?.list || [];

        const official = [];
        const globalCharts = [];
        const featured = [];

        list.forEach((item) => {
            const sheetItem = toSheetItem(item);
            if (!sheetItem) {
                return;
            }
            if (OFFICIAL_CHART_IDS.includes(sheetItem.id)) {
                official.push(sheetItem);
                return;
            }
            const isGlobal = GLOBAL_CHART_KEYWORDS.some((keyword) =>
                sheetItem.title.includes(keyword),
            );
            if (isGlobal) {
                globalCharts.push(sheetItem);
            } else {
                featured.push(sheetItem);
            }
        });

        return [
            { title: '官方榜单', data: official },
            { title: '全球榜单', data: globalCharts },
            { title: '特色榜单', data: featured },
        ];
    },

    async getTopListDetail(topListItem, page) {
        const id = topListItem?.id;
        if (!id) {
            return { topListItem: topListItem || {}, musicList: [], isEnd: true };
        }
        const playlist = await fetchPlaylistDetail(id);
        const musicList = toMusicList(playlist.tracks);
        const { musicList: currentList, isEnd } = paginate(
            musicList,
            page,
            DETAIL_PAGE_SIZE,
        );
        return {
            topListItem: {
                ...topListItem,
                ...(toSheetItem(playlist) || {}),
                trackCount: musicList.length,
            },
            musicList: currentList,
            isEnd,
        };
    },

    async getMusicSheetInfo(sheetItem, page) {
        const id = sheetItem?.id;
        if (!id) {
            return { sheetItem: sheetItem || {}, musicList: [], isEnd: true };
        }
        const current = Math.max(1, Number(page) || 1);
        const parsed = parseMediaId(id);

        // 酷狗兜底通道的歌单
        if (parsed.source === 'kg') {
            const musicList = await fetchKugouTracks(KG_SHEET_SONG_API, {
                specialid: parsed.nativeId,
                page: current,
                pagesize: DETAIL_PAGE_SIZE,
            });
            return {
                sheetItem: {
                    ...sheetItem,
                    worksNum: musicList.length,
                },
                musicList,
                isEnd: musicList.length < DETAIL_PAGE_SIZE,
            };
        }

        const playlist = await fetchPlaylistDetail(parsed.nativeId);
        const musicList = toMusicList(playlist.tracks);
        const { musicList: currentList, isEnd } = paginate(
            musicList,
            page,
            DETAIL_PAGE_SIZE,
        );
        return {
            sheetItem: {
                ...sheetItem,
                ...(toSheetItem(playlist) || {}),
                trackCount: musicList.length,
            },
            musicList: currentList,
            isEnd,
        };
    },

    async getAlbumInfo(albumItem, page) {
        const id = albumItem?.id;
        if (!id) {
            return { albumItem: albumItem || {}, musicList: [], isEnd: true };
        }
        const current = Math.max(1, Number(page) || 1);
        const parsed = parseMediaId(id);

        // 酷狗兜底通道的专辑
        if (parsed.source === 'kg') {
            const musicList = await fetchKugouTracks(KG_ALBUM_SONG_API, {
                albumid: parsed.nativeId,
                page: current,
                pagesize: DETAIL_PAGE_SIZE,
            });
            return {
                albumItem: {
                    ...albumItem,
                    worksNum: musicList.length,
                },
                musicList,
                isEnd: musicList.length < DETAIL_PAGE_SIZE,
            };
        }

        const data = await request('/api/album/' + encodeURIComponent(parsed.nativeId));
        const album = data?.album || {};
        const musicList = toMusicList(album.songs);
        const { musicList: currentList, isEnd } = paginate(
            musicList,
            page,
            DETAIL_PAGE_SIZE,
        );
        return {
            albumItem: { ...albumItem, ...(toAlbumItem(album) || {}) },
            musicList: currentList,
            isEnd,
        };
    },

    /**
     * 歌手页的作品：type 为 music 时是歌曲，为 album 时是专辑。
     *
     * 歌手页只认这个方法，没有它点进歌手就是空页。
     */
    async getArtistWorks(artistItem, page, type) {
        const id = artistItem?.id;
        if (!id) {
            return { data: [], isEnd: true };
        }
        const current = Math.max(1, Number(page) || 1);
        const parsed = parseMediaId(id);

        // 酷狗兜底通道的歌手
        if (parsed.source === 'kg') {
            if (type === 'album') {
                // 酷狗没有歌手专辑列表接口
                return { data: [], isEnd: true };
            }
            const data = await getJson(
                KG_SINGER_SONG_API,
                {
                    singerid: parsed.nativeId,
                    page: current,
                    pagesize: DETAIL_PAGE_SIZE,
                },
                { referer: 'https://www.kugou.com/' },
            ).catch(() => null);
            const list = data?.data?.info || [];
            const total = Number(data?.data?.total) || 0;
            const musicList = list.map(toKgMusicItem).filter(Boolean);
            return {
                data: musicList,
                isEnd:
                    current * DETAIL_PAGE_SIZE >= total ||
                    musicList.length < DETAIL_PAGE_SIZE,
            };
        }

        // 网易云
        if (type === 'album') {
            // 歌手的专辑走另一个接口，/api/artist/<id> 只给热门歌曲
            const detail = await request(
                '/api/artist/albums/' + encodeURIComponent(parsed.nativeId),
                {
                    limit: DETAIL_PAGE_SIZE,
                    offset: (current - 1) * DETAIL_PAGE_SIZE,
                },
            );
            const albums = (detail?.hotAlbums || [])
                .map(toAlbumItem)
                .filter(Boolean);
            return {
                data: albums,
                isEnd: detail?.more === false || albums.length < DETAIL_PAGE_SIZE,
            };
        }
        const detail = await request(
            '/api/artist/' + encodeURIComponent(parsed.nativeId),
        );
        // hotSongs 与 artist 平级，不在 artist 里面
        const songs = (detail?.hotSongs || []).map(toMusicItem).filter(Boolean);
        const sliced = paginate(songs, current, DETAIL_PAGE_SIZE);
        return { data: sliced.musicList, isEnd: sliced.isEnd };
    },

    async importMusicItem(urlLike) {
        const id = extractSongId(urlLike);
        if (!id) {
            throw new Error('无法识别的歌曲链接或 ID');
        }
        const data = await request('/api/song/detail', { ids: '[' + id + ']' });
        const musicItem = toMusicItem((data?.songs || [])[0]);
        if (!musicItem) {
            throw new Error('未找到该歌曲');
        }
        return musicItem;
    },

    async importMusicSheet(input) {
        const resource = extractResourceId(input);
        if (!resource) {
            throw new Error('无法识别的歌单链接或 ID');
        }
        if (resource.type === 'song') {
            const data = await request('/api/song/detail', {
                ids: '[' + resource.id + ']',
            });
            const musicList = toMusicList(data?.songs);
            if (!musicList.length) {
                throw new Error('未找到该歌曲');
            }
            return musicList;
        }
        const playlist = await fetchPlaylistDetail(resource.id);
        const musicList = toMusicList(playlist.tracks);
        if (!musicList.length) {
            throw new Error('歌单为空，或需要登录后才能访问');
        }
        return musicList;
    },

    async getMediaSource(musicItem, quality) {
        const id = musicItem?.id;
        if (!id) {
            throw new Error('缺少歌曲 ID');
        }
        const parsed = parseMediaId(id);

        // 酷狗兜底通道的曲目：hash 换直链
        if (parsed.source === 'kg') {
            const source = await fetchKugouSource(parsed.nativeId);
            if (source) {
                return {
                    url: toHttps(source.url),
                    headers: {
                        'user-agent': USER_AGENT,
                        referer: 'https://www.kugou.com/',
                    },
                    // 音源的真实时长（秒）。回传上去，应用层立刻就能判断
                    // 「这条其实只有 30 秒试听」，不用等浏览器播出来才量。
                    ...(source.duration > 0 ? {duration: source.duration} : {}),
                };
            }
            // 酷狗那边是付费曲或 hash 失效，按同名歌去 QQ 音乐找一份能播的
            const qq = await fetchQQSourceByName(
                String(musicItem?.title || '').trim(),
                String(musicItem?.artist || '').trim(),
                quality,
            ).catch(() => null);
            if (qq) {
                return {
                    url: qq.url,
                    headers: {
                        'user-agent': USER_AGENT,
                        referer: 'https://y.qq.com/',
                    },
                };
            }
            throw new Error('该歌曲暂无音源，可能需要登录或该歌曲为 VIP');
        }

        const maxQuality = String(getUserVariables().maxQuality || '').trim();
        let target = QUALITY_BITRATE[quality] ? quality : 'standard';
        if (maxQuality && QUALITY_BITRATE[maxQuality]) {
            const limit = QUALITY_ORDER.indexOf(maxQuality);
            const current = QUALITY_ORDER.indexOf(target);
            if (current > limit) {
                target = maxQuality;
            }
        }
        const data = await request('/api/song/enhance/player/url', {
            ids: '[' + parsed.nativeId + ']',
            br: QUALITY_BITRATE[target],
        });
        const source = (data?.data || [])[0];
        if (!source?.url) {
            throw new Error('该歌曲暂无音源，可能需要登录或该歌曲为 VIP');
        }
        // 网易云的这个接口会给出体积与码率，能算出音源的真实时长。
        // 回传上去，应用层立刻就能判断「这条其实只有 30 秒试听」，
        // 不用等浏览器把音频播出来量（那要等到第 7 秒左右）。
        const realDuration = estimateDurationFromSize(
            Number(source.size || 0),
            // 网易云的 br 是比特/秒，换成千比特/秒
            Number(source.br || 0) / 1000,
        );
        return {
            url: toHttps(source.url),
            headers: {
                'user-agent': USER_AGENT,
                referer: 'https://music.163.com/',
            },
            ...(realDuration > 0 ? {duration: realDuration} : {}),
        };
    },

    async getLyric(musicItem) {
        const id = musicItem?.id;
        if (!id) {
            throw new Error('缺少歌曲 ID');
        }
        const parsed = parseMediaId(id);

        // 酷狗兜底通道的曲目：网易云没有这首歌，直接走 QQ 音乐与 LRCLIB
        if (parsed.source === 'kg') {
            // 只用条目自带的信息反查，别拿 kg: 开头的 id 去问网易云
            const song = {
                title: String(musicItem?.title || '').trim(),
                artist: String(musicItem?.artist || '').trim(),
            };
            const fallback = await fetchFallbackLyric(song.title, song.artist);
            if (fallback) {
                return fallback;
            }
            return { rawLrc: NO_LYRIC_LRC, translation: '' };
        }

        const data = await request('/api/song/lyric', {
            id: String(parsed.nativeId),
            lv: 1,
            kv: 1,
            tv: -1,
        });
        const rawLrc = data?.lrc?.lyric || '';
        const translation = cleanTranslation(data?.tlyric?.lyric);
        if (isUsableLyric(rawLrc)) {
            return { rawLrc, translation };
        }
        // 网易云没有这首歌的歌词，改从 QQ 音乐与 LRCLIB 取
        const song = await resolveSongName(musicItem);
        const fallback = await fetchFallbackLyric(song.title, song.artist);
        if (fallback) {
            return fallback;
        }
        if (rawLrc.trim() || translation.trim()) {
            return { rawLrc, translation };
        }
        return { rawLrc: NO_LYRIC_LRC, translation: '' };
    },

    async search(query, page, type) {
        const searchType = SEARCH_TYPE[type] ?? SEARCH_TYPE.music;
        const current = Math.max(1, Number(page) || 1);
        const offset = (current - 1) * SEARCH_PAGE_SIZE;

        const { result, errors, allFailed } = await searchMulti(
            String(query ?? ''),
            searchType,
            SEARCH_PAGE_SIZE,
            offset,
        );

        let raw = [];
        let total = 0;

        if (!allFailed) {
            if (searchType === 1) {
                raw = result.songs || [];
                total = result.songCount || 0;
            } else if (searchType === 10) {
                raw = result.albums || [];
                total = result.albumCount || 0;
            } else if (searchType === 100) {
                raw = result.artists || [];
                total = result.artistCount || 0;
            } else {
                raw = result.playlists || [];
                total = result.playlistCount || 0;
            }
        }

        let data2 = [];
        if (type === 'album') {
            data2 = raw.map(toAlbumItem).filter(Boolean);
        } else if (type === 'artist') {
            data2 = raw.map(toArtistItem).filter(Boolean);
        } else if (type === 'sheet') {
            data2 = raw.map(toSheetItem).filter(Boolean);
        } else {
            data2 = raw.map(toMusicItem).filter(Boolean);
        }

        /**
         * 网易云官方一个结果都没有时（境外 IP 被风控挡成 code=-462，
         * 桌面端在国内基本不会走到这里），退到酷狗兜底。
         *
         * 歌曲类型不兜底：歌曲检索另有「完整版搜索」这个多源插件，
         * 这里再兜一遍反而和它重复。
         */
        if (!data2.length && (type === 'album' || type === 'artist' || type === 'sheet')) {
            const fallback = await searchKugouMedia(String(query ?? ''), type, current);
            if (fallback.data.length) {
                data2 = fallback.data;
                total = fallback.total || fallback.data.length;
            }
        }

        if (!data2.length && allFailed) {
            throw new Error(`搜索接口暂时不可用：${errors.join('; ')}`);
        }

        return {
            data: data2,
            isEnd: data2.length === 0 || offset + data2.length >= total,
        };
    },
};
