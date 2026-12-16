/**
 * 自由音乐 —— 网易云音乐聚合插件
 *
 * 解决的问题：网易云上不少歌曲是 VIP，不登录只能拿到 30 秒左右的试听片段。
 * 本插件做两件事：
 *   1. 搜索时只吐出能整轨播放的歌曲 —— 用接口实际返回的可播时长校验；
 *   2. 提供 getMusicAlternatives，给应用内「搜索完整播放版本」入口用：
 *      按歌名/歌手搜出同一首歌的其他版本，同样只保留整轨可播的候选。
 *
 * 平台标识（数据键）：完整版搜索 —— 不能改，老歌单里的条目靠它取音源。
 * 界面显示名：自由音乐（见下面的 displayName）。
 */

const axios = require('axios');

const PLATFORM = '完整版搜索';
const API_HOST = 'https://music.163.com';

// QQ 音乐与酷狗的官方接口。两者从海外直连都可用，
// 是网页版服务端在网易云被风控时的并列来源。
const QQ_SEARCH_API = 'https://c.y.qq.com/soso/fcgi-bin/client_search_cp';
const QQ_LYRIC_API = 'https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg';
const QQ_LINK_API = 'https://api.vkeys.cn/music/tencent/song/link';
const KUGOU_SEARCH_API = 'https://mobileservice.kugou.com/api/v3/search/song';
const KUGOU_PLAY_API = 'https://m.kugou.com/app/i/getSongInfo.php';
const KUGOU_LYRIC_SEARCH_API = 'https://krcs.kugou.com/search';
const KUGOU_LYRIC_DOWNLOAD_API = 'https://lyrics.kugou.com/download';

/**
 * 候选 id 的来源前缀。
 *
 * 网易云的 id 是纯数字，**保持原样** —— 老歌单里存的就是这种 id，
 * 换掉前缀会让它们全部取不到源。
 */
const QQ_ID_PREFIX = 'qq:';
const KG_ID_PREFIX = 'kg:';

const SEARCH_PAGE_SIZE = 30;
const ALTERNATIVE_LIMIT = 20;
// 网易云搜索单次最多返回 100 条
const CANDIDATE_LIMIT = 100;
// 播放地址接口一次最多稳妥处理 25 个 id
const ID_CHUNK_SIZE = 25;

const USER_AGENT =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

// 网易云 Web 接口在缺少客户端标识时只吐出 10 首歌，
// 带上 os / appver 才会返回完整结果。
const CLIENT_COOKIE = { os: 'pc', appver: '2.9.7' };

const QUALITY_BITRATE = {
    low: 64000,
    standard: 128000,
    high: 320000,
    super: 999000,
};

// 校验长度时统一按 128k 折算
const CHECK_BR = 128000;
const CHECK_BYTES_PER_SEC = CHECK_BR / 8;

// 整轨的音频长度至少要达到理论值的这个比例。
// 实测整轨约 1.00，试听片段约 0.10~0.19，两者区分得很开。
const FULL_LENGTH_RATIO = 0.5;
// 播放地址接口直接给出实际可播时长（毫秒），与歌曲声明时长相比更可靠。
// 试听片段只有原曲的一成左右，这里取 0.9 留出编码误差余量。
const FULL_TIME_RATIO = 0.9;
// 候选时长至少要达到原曲的这个比例才算这首歌的完整版，
// 否则几十秒的片段会混进来。
const MIN_DURATION_RATIO = 0.5;

// 伴奏版本要跟原曲基本等长才算「完整版伴奏」，
// 短于这个比例的多半是间奏片段或前奏。
const INSTRUMENTAL_MIN_RATIO = 0.85;
const INSTRUMENTAL_MAX_RATIO = 1.3;

// 标题里带这些标记的才算伴奏
const INSTRUMENTAL_MARKERS = [
    '伴奏',
    '纯音乐',
    '纯器乐',
    'instrumental',
    'karaoke',
    '卡拉ok',
    '卡拉OK',
    '卡啦ok',
    '卡啦OK',
    '伴唱',
    '消音',
    '消声',
    'ktv',
    'backing track',
    'no vocals',
    '人声消除',
];

// 卡拉OK伴唱标记：人声被分离出来当引导声，唱起来最合用。
// 伴奏 / 纯音乐 / 消音 这些是「人声被整个拿掉」的纯器乐，
// 一样能拿来唱，但不是伴唱轨，标签上要区分开
const KARAOKE_MARKERS = [
    'karaoke',
    '卡拉ok',
    '卡拉OK',
    '卡啦ok',
    '卡啦OK',
    '伴唱',
    'K歌',
];

// 这些是伴奏的近亲，但更像改编演奏版，排在真正的伴奏后面
const INSTRUMENTAL_LIKE_MARKERS = ['纯钢琴', '钢琴版', '钢琴曲', '钢琴伴奏'];

// 伴奏、改编、加速慢速、儿童/冥想类衍生录音都不算「同一首歌的完整版」。
// 这些噪音版本往往时长也接近原曲，光靠长度筛选会把它们排到前面。
const NOISE_MARKERS = [    '伴奏',
    '纯音乐',
    '纯钢琴',
    '钢琴版',
    '钢琴曲',
    '纯器乐',
    '间奏',
    '前奏',
    '尾奏',
    'instrumental',
    'karaoke',
    '卡拉ok',
    '铃声',
    'ringtone',
    'remix',
    'mashup',
    'sped up',
    'slowed',
    'reverb',
    '咚鼓',
    '鼓版',
    '加速版',
    '慢速版',
    '变速',
    'nightcore',
    '八度',
    '童谣',
    '儿歌',
    '吉他版',
    '古筝版',
    '二胡版',
    'piano version',
    'piano cover',
    'lofi',
    'lo-fi',
    'kidz bop',
    'sing along',
    'lullaby',
    'nursery rhyme',
    'meditation',
    'sleep music',
    'dj版',
    'dub版',
    '萨克斯版',
    '小提琴版',
    '大提琴版',
    '琵琶版',
    '弦乐版',
    '管弦版',
    '交响版',
    '电音版',
];

// 格式信息藏在歌手名里的情况（「信仰 / DJ阿哲」），只看歌名会漏掉
const NOISE_ARTIST_MARKERS = [
    /伴奏/,
    /纯音乐/,
    /instrumental/,
    /(?:^|[^a-z])dj/,
    /remix/,
    /铃声/,
    /ringtone/,
];

/* ------------------------- 境内聚合通道（GD音乐台） ------------------------- */

/**
 * GD音乐台 —— 服务在中国境内的第三方聚合 API。
 *
 * 为什么需要它：网易云对**搜索接口**与**取链接口**按 IP 分级风控，
 * 境外 IP 拿到的是 -462 与 url:null（详情与歌词接口境外反而可用）。
 * 网页版服务端部署在海外，直连网易云必然失败。
 *
 * 但它在**境外机房 IP 上会被 Cloudflare 拦成 403 挑战页**
 * （实测服务器出口三种请求全部 403），所以它只是桌面端（境内）的兜底，
 * 服务器端的完整版供给由 QQ 音乐与酷狗承担。
 *
 * 通道分工：
 * - 搜索 / 取链 → GD音乐台（境内）
 * - 补 duration / 封面 → 网易云官方详情接口（境外可用）
 */
const GD_API = 'https://music-api.gdstudio.xyz/api.php';
const GD_TIMEOUT = 8000;
// GD音乐台的限流按**频率**触发：静默约 40 秒后第一次请求必成功，
// 紧接着连发就会 503。所以重试次数不必多，但间隔必须等够久。
const GD_MAX_RETRY = 3;
const GD_RETRY_DELAYS = [1500, 8000, 15000];
// GD音乐台的搜索结果没有 duration，这里限制单次补详情的 id 数量
const GD_DETAIL_BATCH = 50;
// Meting 取链用 302 跳转到 music.126.net 直链
const METING_TIMEOUT = 8000;

/**
 * GD音乐台的冷却时间（毫秒）。
 *
 * 实测 GD音乐台的限流按「静默时长」触发：安静一段时间后的第一次请求必成功，
 * 紧接着连发就 503。所以成功一次之后要静默一段时间，
 * 这段时间内的检索直接走 QQ / 酷狗，别去撞限流。
 */
const GD_COOLDOWN = 40 * 1000;
/** 上一次 GD音乐台成功请求的时间，0 表示还没用过 */
let gdLastSuccessAt = 0;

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

function gdInCooldown() {
    return Date.now() - gdLastSuccessAt < GD_COOLDOWN;
}

/**
 * GD音乐台的请求一律排队，串行发出去。
 *
 * 实测并发 8 个请求会全部 503，限流是按并发触发的。
 */
let gdQueue = Promise.resolve();

function gdEnqueue(task) {
    const run = gdQueue.then(task, task);
    gdQueue = run.then(
        () => undefined,
        () => undefined,
    );
    return run;
}

/**
 * 带退避重试的 GET。
 *
 * GD音乐台被限流时会返回 503，重试一次多半就能拿到结果。
 */
async function gdRequest(params) {
    let lastError = null;
    for (let attempt = 0; attempt <= GD_MAX_RETRY; attempt++) {
        if (attempt > 0) {
            await new Promise((resolve) =>
                setTimeout(resolve, GD_RETRY_DELAYS[attempt - 1] ?? 900),
            );
        }
        try {
            // GD音乐台的限流按并发触发，所以所有请求排队串行发出去
            const data = await gdEnqueue(async () => {
                const response = await axios.get(GD_API, {
                    params: params || {},
                    headers: { 'user-agent': USER_AGENT },
                    timeout: GD_TIMEOUT,
                });
                return response.data;
            });
            gdLastSuccessAt = Date.now();
            return data;
        } catch (e) {
            lastError = e;
            // 403 是 Cloudflare 的拦截（境外机房 IP 会被挡），
            // 不是限流，重试多少次都没用，直接放弃。
            if (Number(e?.response?.status) === 403) {
                throw e;
            }
        }
    }
    throw lastError ?? new Error('GD音乐台请求失败');
}

/**
 * GD音乐台搜索网易云。
 *
 * 返回的字段与网易云官方搜索结果**刻意保持同一套命名**（ar / al / dt），
 * 这样下游的过滤、打分、整轨判定逻辑可以原样复用，不用写两套。
 */
async function gdSearch(query, limit) {
    const data = await gdRequest({
        types: 'search',
        source: 'netease',
        name: query,
        count: limit,
    });
    const list = Array.isArray(data) ? data : [];
    return list
        .filter((it) => it && it.id && it.name)
        .map((it) => ({
            id: String(it.id),
            name: String(it.name),
            ar: (Array.isArray(it.artist) ? it.artist : [it.artist])
                .filter(Boolean)
                .map((name) => ({ name: String(name) })),
            al: {
                name: String(it.album || ''),
                // GD音乐台只给 pic_id，而网易云封面直链需要带哈希前缀
                // （p2.music.126.net/<picId>.jpg 实测 404），
                // 所以封面留给 gdResolveDuration 用详情接口补
                picUrl: '',
            },
            // GD音乐台的搜索结果不带时长，这里先留 0，
            // 由 gdResolveDuration 用网易云详情接口补齐
            dt: 0,
        }));
}

/**
 * 用网易云官方详情接口补 duration 与封面。
 *
 * 详情接口对境外 IP 是开放的（实测服务器可直接调用），
 * 正好补上 GD音乐台搜索结果缺的那一块。
 */
async function gdResolveDuration(songs) {
    const missing = songs.filter((song) => !songDurationMs(song));
    if (!missing.length) {
        return songs;
    }
    const detail = new Map();
    for (let i = 0; i < missing.length; i += GD_DETAIL_BATCH) {
        const chunk = missing.slice(i, i + GD_DETAIL_BATCH);
        try {
            const data = await request('/api/song/detail', {
                ids: JSON.stringify(chunk.map((song) => song.id)),
            });
            for (const song of data?.songs || []) {
                detail.set(String(song.id), song);
            }
        } catch (e) {
            // 详情拿不到就不补，下游按「时长未知」处理
        }
    }
    if (!detail.size) {
        return songs;
    }
    return songs.map((song) => {
        const raw = detail.get(String(song.id));
        if (!raw) {
            return song;
        }
        const merged = { ...song };
        const duration = songDurationMs(raw);
        if (duration > 0) {
            merged.dt = duration;
        }
        const picUrl = raw?.al?.picUrl || raw?.album?.picUrl;
        if (picUrl && !merged.al?.picUrl) {
            merged.al = { ...merged.al, picUrl: toHttps(picUrl) };
        }
        return merged;
    });
}

/**
 * GD音乐台取链。
 *
 * 返回的 url 是 music.126.net 直链（境外可下载），
 * 并带上 size 与 br —— 由它们反推可播秒数，
 * 判定逻辑与官方 player/url 的 time 字段保持一致。
 *
 * 注意：GD音乐台的限流是**按并发**触发的（实测并发 8 个全部 503，
 * 串行才有成功率），所以这里必须串行，且失败后要等够久。
 * 单次请求本身就要 4~8 秒，因此不能对上百个候选逐个取链 ——
 * 取链只用于**最终挑中的那几首**。
 */
async function gdFetchPlaySources(ids) {
    const sources = new Map();
    for (const id of ids) {
        try {
            const data = await gdRequest({
                types: 'url',
                source: 'netease',
                id: String(id),
                br: CHECK_BR,
            });
            if (!data || !data.url) {
                continue;
            }
            const br = Number(data.br || 0);
            const size = Number(data.size || 0);
            // size 是字节、br 是 bps，可播秒数 = size * 8 / br
            const seconds = br > 0 && size > 0 ? (size * 8) / br : 0;
            sources.set(String(id), {
                url: toHttps(String(data.url)),
                br,
                size,
                time: Math.round(seconds * 1000),
            });
        } catch (e) {
            // 这一首取不到就跳过，不影响其它
        }
    }
    return sources;
}

/**
 * Meting 取链（境内聚合，第二个备用通道）。
 *
 * Meting 用 302 把请求重定向到 music.126.net 直链，
 * 所以这里只取重定向目标，不把音频内容读下来。
 *
 * 再配一次 HEAD 拿 content-length —— 由字节数就能判断这段音源是整轨还是试听片段：
 * 实测 721023 字节（45 秒）是试听片段，13770754 字节（861 秒）才是整轨。
 * 这一步极快（实测 8 个 id 总耗时 0.7 秒），比 GD音乐台的逐个取链（4~8 秒/首）快一个量级。
 */
async function metingFetchPlaySource(id) {
    const response = await axios.get(
        'https://api.injahow.cn/meting/',
        {
            params: { server: 'netease', type: 'url', id: String(id) },
            timeout: METING_TIMEOUT,
            headers: { 'user-agent': USER_AGENT },
            // 不跟随重定向：我们要的是 Location 里的直链
            maxRedirects: 0,
            validateStatus: () => true,
        },
    );
    const location = response?.headers?.location;
    if (response?.status !== 302 || !location) {
        return null;
    }
    const url = toHttps(String(location));
    // 拿到字节数才能判断整轨；拿不到就只给链接（调用方按「时长未知」处理）
    let size = 0;
    try {
        const head = await axios.head(url, {
            timeout: METING_TIMEOUT,
            headers: { 'user-agent': USER_AGENT },
            validateStatus: () => true,
        });
        size = Number(head?.headers?.['content-length'] || 0);
    } catch (e) {
        // HEAD 失败就当没有字节数
    }
    // Meting 只给直链与字节数，按 128k 折算出可播秒数，
    // 让下游的整轨判定与官方 player/url 的 time 字段口径一致。
    // 不折算的话 time 为 0，整轨校验会被整段跳过，
    // 45 秒的试听片段会被当成整轨发出去。
    const time = size > 0 ? Math.round(((size * 8) / CHECK_BR) * 1000) : 0;
    return { url, size, br: CHECK_BR, time };
}

/**
 * 境内聚合通道取链：先试 Meting（快），再试 GD音乐台（慢但更全）。
 *
 * 两条都拿不到就返回空，交给上层报错。
 */
async function aggregatedFetchPlaySources(ids, budget = AGGREGATOR_BUDGET) {
    const sources = new Map();
    const missing = [];
    const startedAt = Date.now();
    // Meting 逐个查是串行的，十二三个候选就是二十多次串行往返。
    // 限流并发即可 —— 它只是个重定向服务，不按并发限流。
    await mapWithLimit(ids, 6, async (id) => {
        // 预算用完了就不再往下试 —— 这层本来就是最慢也最不可靠的一层
        if (Date.now() - startedAt > budget) {
            missing.push(id);
            return;
        }
        try {
            const meting = await metingFetchPlaySource(id);
            if (meting?.url) {
                sources.set(String(id), meting);
            } else {
                missing.push(id);
            }
        } catch (e) {
            missing.push(id);
        }
    });
    if (missing.length) {
        // GD音乐台只能串行发（并发会被 503），而且每首 4~8 秒。
        // 剩下的预算只够试几个，剩下的放弃。
        const left = budget - (Date.now() - startedAt);
        if (left > GD_TIMEOUT) {
            const limit = Math.max(
                0,
                Math.min(missing.length, Math.floor(left / GD_TIMEOUT)),
            );
            const gd = await gdFetchPlaySources(missing.slice(0, limit));
            for (const [id, source] of gd) {
                sources.set(id, source);
            }
        }
    }
    return sources;
}

/**
 * GD音乐台取词。
 *
 * 返回的是带时间轴的歌词，格式与网易云的 rawLrc 一致。
 */
async function gdFetchLyric(id) {
    const data = await gdRequest({
        types: 'lyric',
        source: 'netease',
        id: String(id),
    });
    const lrc = typeof data?.lyric === 'string' ? data.lyric : '';
    return lrc;
}

/* ------------------------- 缓存与来源分派 ------------------------- */

/**
 * 搜索结果的缓存时间（毫秒）。
 *
 * 网页版服务端部署在海外，GD音乐台这种境内聚合接口又是限流的，
 * 同一个词反复搜时直接用缓存，既快又不占限流额度。
 */
const SEARCH_CACHE_TTL = 10 * 60 * 1000;
/** 缓存条目上限，超出后按写入顺序淘汰 */
const SEARCH_CACHE_LIMIT = 80;

/** key -> { at, value } */
const searchCache = new Map();

function readCache(cache, key) {
    const hit = cache.get(key);
    if (!hit) {
        return null;
    }
    if (Date.now() - hit.at > SEARCH_CACHE_TTL) {
        cache.delete(key);
        return null;
    }
    return hit.value;
}

function writeCache(cache, key, value) {
    if (cache.size >= SEARCH_CACHE_LIMIT) {
        const oldest = cache.keys().next().value;
        cache.delete(oldest);
    }
    cache.set(key, { at: Date.now(), value });
    return value;
}

/**
 * 候选 id 属于哪个来源。
 *
 * 纯数字是网易云（保持老歌单的 id 原样可用），
 * 带前缀的是 QQ 音乐与酷狗。
 */
function parseSourceId(id) {
    const text = String(id ?? '').trim();
    if (text.startsWith(QQ_ID_PREFIX)) {
        return { source: 'qq', nativeId: text.slice(QQ_ID_PREFIX.length) };
    }
    if (text.startsWith(KG_ID_PREFIX)) {
        return { source: 'kg', nativeId: text.slice(KG_ID_PREFIX.length) };
    }
    return { source: 'ne', nativeId: text };
}

/**
 * 音源要带的请求头。
 *
 * 各大平台的 CDN 都要 referer 对得上，缺了会拒掉直链。
 */
function sourceHeaders(source) {
    if (source === 'qq') {
        return { 'user-agent': USER_AGENT, referer: 'https://y.qq.com/' };
    }
    if (source === 'kg') {
        return { 'user-agent': USER_AGENT, referer: 'https://www.kugou.com/' };
    }
    return { 'user-agent': USER_AGENT, referer: 'https://music.163.com/' };
}

/**
 * 带并发上限地跑一批任务。
 *
 * QQ 与酷狗的取链只能一个个来，但全串行又太慢，
 * 所以限制并发数，既不拖时间也不把对方接口打挂。
 */
async function mapWithLimit(items, limit, fn) {
    const results = [];
    let cursor = 0;
    const workers = new Array(Math.max(1, Math.min(limit, items.length)))
        .fill(0)
        .map(async () => {
            while (cursor < items.length) {
                const index = cursor;
                cursor += 1;
                try {
                    results.push(await fn(items[index], index));
                } catch (e) {
                    // 单个失败不影响其它
                }
            }
        });
    await Promise.all(workers);
    return results;
}

/* ---------------------------- QQ 音乐通道 ---------------------------- */

/** QQ 音乐的音质档位：3=96k 6=128k 8=320k 10=无损 */
const QQ_QUALITY_CHAIN = {
    low: [3],
    standard: [6, 3, 8],
    high: [8, 6, 3],
    super: [10, 8, 6, 3],
};

/**
 * 各来源单次检索的条数上限。
 *
 * 超过上限不会报错，而是**直接返回空结果** ——
 * 实测 QQ 传 n=100 返回 0 条（n=60 正常），酷狗一律最多给 30 条。
 * 所以这里必须自己夹住。
 */
const QQ_SEARCH_LIMIT = 50;
const KG_SEARCH_LIMIT = 30;

/**
 * QQ 音乐搜索。
 *
 * 官方接口，实测从海外直连可用（服务端在新加坡也能搜到真实条目）。
 * 返回的字段统一成网易云那套（ar / al / dt），下游的过滤与整轨判定不用改。
 */
async function searchQq(query, limit) {
    const response = await axios.get(QQ_SEARCH_API, {
        params: {
            p: 1,
            n: Math.min(limit, QQ_SEARCH_LIMIT),
            w: query,
            format: 'json',
        },
        headers: { 'user-agent': USER_AGENT, referer: 'https://y.qq.com/' },
        timeout: 8000,
    });
    // 响应体是 { code, data: { song: { list } } }
    const list = response?.data?.data?.song?.list || [];
    return list
        .filter((it) => it?.songmid && it?.songname)
        .map((it) => ({
            id: QQ_ID_PREFIX + String(it.songmid),
            name: String(it.songname),
            ar: (it.singer || [])
                .map((s) => ({ name: String(s?.name || '') }))
                .filter((a) => a.name),
            al: { name: String(it.albumname || ''), picUrl: '' },
            // interval 是秒
            dt: Number(it.interval || 0) * 1000,
        }));
}

/**
 * 量一段直链实际能播多长（毫秒）。
 *
 * QQ 的直链只给码率，不给时长；用 Range 请求读回总字节数换算。
 * 只取 2 个字节，不会把音频下载下来。
 */
async function measurePlayableTime(url, kbps) {
    if (!url || !kbps) {
        return 0;
    }
    try {
        const response = await axios.get(url, {
            headers: {
                'user-agent': USER_AGENT,
                referer: 'https://y.qq.com/',
                Range: 'bytes=0-1',
            },
            timeout: 8000,
            responseType: 'arraybuffer',
            validateStatus: (status) => status >= 200 && status < 400,
        });
        const range = String(response.headers?.['content-range'] || '');
        const matched = range.match(/\/(\d+)\s*$/);
        const total = matched
            ? Number(matched[1])
            : Number(response.headers?.['content-length'] || 0);
        if (!total) {
            return 0;
        }
        return Math.round(((total * 8) / (kbps * 1000)) * 1000);
    } catch (e) {
        return 0;
    }
}

/**
 * QQ 音乐取链。
 *
 * 走 vkeys（境内聚合），按音质档逐级降级。
 */
async function fetchQqSource(mid, quality) {
    const chain = QQ_QUALITY_CHAIN[quality] || QQ_QUALITY_CHAIN.standard;
    for (const level of chain) {
        try {
            const response = await axios.get(QQ_LINK_API, {
                params: { mid, quality: level },
                headers: { 'user-agent': USER_AGENT },
                timeout: 8000,
            });
            // 响应体是 { code, data: { url, kbps } }
            const body = response?.data;
            if (Number(body?.code) !== 0 || !body?.data?.url) {
                continue;
            }
            const url = toHttps(String(body.data.url));
            // vkeys 的 kbps 是字符串（"127kbps"），直接 Number 会得到 NaN
            const kbps =
                parseFloat(String(body.data.kbps || '').replace(/[^\d.]/g, '')) || 0;
            const time = await measurePlayableTime(url, kbps);
            return { url, time, size: 0, br: kbps * 1000 };
        } catch (e) {
            // 这一档取不到就试下一档
        }
    }
    return null;
}

/** QQ 音乐歌词 */
async function fetchQqLyric(mid) {
    try {
        const response = await axios.get(QQ_LYRIC_API, {
            params: { songmid: mid, format: 'json', nobase64: 1, g_tk: 5381 },
            headers: { 'user-agent': USER_AGENT, referer: 'https://y.qq.com/' },
            timeout: 6000,
        });
        const body = response?.data;
        if (Number(body?.code) === 0 && body?.lyric) {
            return {
                rawLrc: String(body.lyric),
                translation: String(body.trans || ''),
            };
        }
    } catch (e) {
        // 取不到就当没有
    }
    return null;
}

/* ---------------------------- 酷狗通道 ---------------------------- */

/**
 * 酷狗搜索。
 *
 * 用的是 mobileservice 的接口而不是 songsearch.kugou.com ——
 * 后者对境外出口会直接返回空结果（实测本地 480 条、境外 0 条），
 * 前者境外正常（实测境外 total=412）。
 *
 * duration 是秒。
 */
async function searchKugou(query, limit) {
    const size = Math.min(limit, KG_SEARCH_LIMIT);
    const response = await axios.get(KUGOU_SEARCH_API, {
        params: {
            keyword: query,
            page: 1,
            pagesize: size,
            filter: 10,
            plat: 0,
            count: size,
        },
        headers: { 'user-agent': USER_AGENT, referer: 'https://www.kugou.com/' },
        timeout: 8000,
    });
    const list = response?.data?.data?.info || [];
    return list
        .filter((it) => it?.hash && it?.songname)
        .map((it) => ({
            id: KG_ID_PREFIX + String(it.hash),
            name: String(it.songname),
            ar: String(it.singername || '')
                .split(/[、,，]/)
                .map((name) => ({ name: name.trim() }))
                .filter((a) => a.name),
            al: { name: String(it.album_name || ''), picUrl: '' },
            // 酷狗的 duration 是秒
            dt: Number(it.duration || 0) * 1000,
        }));
}

/**
 * 酷狗取链。
 *
 * 官方 playInfo 接口，返回直链、码率与文件大小，
 * 由大小与码率反推可播秒数。
 *
 * 注意接口里的 time 字段是**时间戳**不是时长，别拿它当可播长度。
 */
async function fetchKugouSource(hash) {
    try {
        const response = await axios.get(KUGOU_PLAY_API, {
            params: { cmd: 'playInfo', hash: String(hash) },
            headers: { 'user-agent': USER_AGENT, referer: 'https://www.kugou.com/' },
            timeout: 10000,
        });
        if (Number(response?.data?.status) !== 1) {
            return null;
        }
        const url =
            response.data.url ||
            (Array.isArray(response.data.backup_url)
                ? response.data.backup_url[0]
                : '');
        if (!url) {
            return null;
        }
        const size = Number(response.data.fileSize || 0);
        const bitRate = Number(response.data.bitRate || 0);
        const time =
            size > 0 && bitRate > 0
                ? Math.round(((size * 8) / (bitRate * 1000)) * 1000)
                : Number(response.data.timeLength || 0);
        return { url: toHttps(String(url)), time, size, br: bitRate * 1000 };
    } catch (e) {
        return null;
    }
}

/** base64 解码 —— 酷狗的歌词内容是 base64 的 */
function decodeBase64(text) {
    const raw = String(text || '');
    if (!raw) {
        return '';
    }
    try {
        if (typeof Buffer !== 'undefined') {
            return Buffer.from(raw, 'base64').toString('utf8');
        }
    } catch (e) {
        // 落到下面的 atob 分支
    }
    try {
        if (typeof atob === 'function') {
            return decodeURIComponent(
                Array.prototype.map
                    .call(atob(raw), (ch) =>
                        '%' + ('00' + ch.charCodeAt(0).toString(16)).slice(-2),
                    )
                    .join(''),
            );
        }
    } catch (e) {
        // 解不出来就当没有
    }
    return '';
}

/**
 * 酷狗歌词：krcs 搜候选，再从 lyrics.kugou.com 下载。
 *
 * krcs 的检索只认歌曲的 hash，所以要用歌名与歌手先搜一次，
 * 拿到 hash 之后再查歌词。
 */
async function fetchKugouLyric(title, artist, durationMs, hash) {
    const keyword = [title, artist].filter(Boolean).join(' ').trim();
    if (!keyword && !hash) {
        return null;
    }
    try {
        const response = await axios.get(KUGOU_LYRIC_SEARCH_API, {
            params: {
                ver: 1,
                man: 'yes',
                client: 'pc',
                keyword,
                duration: Math.round(Number(durationMs || 0)),
                hash: String(hash || ''),
            },
            headers: { 'user-agent': USER_AGENT, referer: 'https://www.kugou.com/' },
            timeout: 6000,
        });
        const candidates = response?.data?.candidates || [];
        const best = candidates.find((it) => it?.accesskey && it?.id);
        if (!best) {
            return null;
        }
        const payload = await axios.get(KUGOU_LYRIC_DOWNLOAD_API, {
            params: {
                ver: 1,
                client: 'pc',
                id: best.id,
                accesskey: best.accesskey,
                fmt: 'lrc',
                charset: 'utf8',
            },
            headers: { 'user-agent': USER_AGENT, referer: 'https://www.kugou.com/' },
            timeout: 6000,
        });
        const rawLrc = decodeBase64(payload?.data?.content);
        if (rawLrc && rawLrc.indexOf('[') >= 0) {
            return { rawLrc, translation: '' };
        }
    } catch (e) {
        // 取不到就当没有
    }
    return null;
}

// 多个搜索引擎互为备份：网易云对单个接口的风控是独立的，
// 一个被拦（405 操作频繁 / -462）时其余的仍然能返回结果。
// search/get 与 cloudsearch/pc 实测稳定，放在前面；
// search/pc 与 search/get/web 波动大，只在前面全部失败时兜底。
const SEARCH_ENGINES = [
    {
        name: 'search/get',
        path: '/api/search/get',
        params: (query, limit, offset) => ({
            s: query,
            type: 1,
            offset,
            limit,
        }),
    },
    {
        name: 'cloudsearch/pc',
        path: '/api/cloudsearch/pc',
        params: (query, limit, offset) => ({
            s: query,
            type: 1,
            offset,
            limit,
        }),
    },
];

const FALLBACK_SEARCH_ENGINES = [
    {
        name: 'search/pc',
        path: '/api/search/pc',
        params: (query, limit, offset) => ({
            s: query,
            type: 1,
            offset,
            limit,
        }),
    },
    {
        name: 'search/get/web',
        path: '/api/search/get/web',
        params: (query, limit, offset) => ({
            csrf_token: '',
            s: query,
            type: 1,
            offset,
            limit,
            total: true,
        }),
    },
];

// 主进程在 rawLrc 与 translation 同时为空时会返回 null，
// 渲染层随后读取 null.rawLrc 抛错，故用占位歌词兜底。
const NO_LYRIC_LRC = '[00:00.00]暂无歌词';


/* ---------------------------- 跨源歌词兜底 ---------------------------- */

// 网易云没有收录这首歌、或这首歌没有歌词时，改从 QQ 音乐与 LRCLIB 取词
const FALLBACK_TIMEOUT = 6000;
/** LRCLIB 常年不稳定，给它更短的超时，别拖累整体取词速度 */
const LRCLIB_TIMEOUT = 3000;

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
async function fetchQQLyricByName(title, artist) {
    const query = [title, artist].filter(Boolean).join(' ').trim();
    if (!query) {
        return [];
    }
    const data = await fallbackGet(
        'https://c.y.qq.com/soso/fcgi-bin/client_search_cp',
        { p: 1, n: 10, w: query, format: 'json' },
        { referer: 'https://y.qq.com/' },
    );
    const list = (data && data.data && data.data.song && data.data.song.list) || [];
    const ranked = list
        .map((song) => {
            const singer = (song.singer || [])
                .map((item) => item && item.name)
                .filter(Boolean)
                .join(' / ');
            return {
                songmid: song.songmid,
                score: songMatchScore(song.songname || '', singer, title, artist),
            };
        })
        .filter((item) => item.songmid)
        .sort((a, b) => b.score - a.score);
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
        accept: 'application/json, text/plain, */*',
        'accept-language': 'zh-CN,zh;q=0.9',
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

// 各引擎返回的字段名不一致，search/get 用 artists/album/duration，
// cloudsearch 用 ar/al/dt，这里统一成一套读取器。
function songArtists(song) {
    const list = song?.ar || song?.artists || [];
    if (!Array.isArray(list)) {
        return [];
    }
    return list
        .map((item) => (typeof item === 'string' ? item : item?.name))
        .filter(Boolean);
}

function songAlbum(song) {
    return song?.al || song?.album || {};
}

function songDurationMs(song) {
    return Number(song?.duration || song?.dt || 0);
}

function songCover(song) {
    const album = songAlbum(song);
    return toHttps(album.picUrl || album.blurPicUrl || '');
}

function pickArtistName(song) {
    return songArtists(song).join(' / ');
}

function toMusicItem(song) {
    if (!song || !song.id) {
        return null;
    }
    const album = songAlbum(song);
    return {
        id: String(song.id),
        platform: PLATFORM,
        title: song.name || '未知歌曲',
        artist: pickArtistName(song) || '未知歌手',
        album: album.name || '',
        artwork: songCover(song),
        duration: Math.round(songDurationMs(song) / 1000),
    };
}

function isNoiseVersion(song) {
    const title = String(song?.name || '').toLowerCase();
    if (NOISE_MARKERS.some((marker) => title.includes(marker))) {
        return true;
    }
    const artist = pickArtistName(song).toLowerCase();
    return NOISE_ARTIST_MARKERS.some((marker) => marker.test(artist));
}

// 归一化歌名：去掉括号内的修饰（Live/Remastered/伴奏…）与分隔符，
// 用来比较「是不是同一首歌」。
function normalizeTitle(text) {
    return String(text || '')
        .replace(/[（(\[【][^）)\]】]*[）)\]】]/g, ' ')
        .replace(/[\s\-–—_·、,，.。!！?？'"“”‘’]+/g, '')
        .toLowerCase()
        .trim();
}

// 把歌名里的修饰成分剥掉，得到「干净歌名」，用它去搜更容易命中原版。
function stripDecoration(title) {
    const cleaned = String(title || '')
        .replace(/[（(\[【][^）)\]】]*[）)\]】]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return cleaned || String(title || '').trim();
}

function titleMatches(originTitle, songName) {
    const origin = normalizeTitle(originTitle);
    const candidate = normalizeTitle(songName);
    if (!origin || !candidate) {
        return false;
    }
    if (origin === candidate) {
        return true;
    }
    if (origin.length < 2 || candidate.length < 2) {
        return false;
    }
    // 只认「候选以原歌名开头」这一种扩展（Live、原唱 XXX、DJ…），
    // 双向包含会把「时光倒流二十年」误当成「十年」。
    return candidate.startsWith(origin);
}

// 候选与原曲歌手的关系：2=完全同名，1=一方包含另一方，0=无关
function artistMatchLevel(song, origin) {
    const artists = songArtists(song);
    const originArtist = String(origin?.artist || '').trim();
    if (!artists.length || !originArtist) {
        return 0;
    }
    const target = originArtist.toLowerCase();
    if (artists.some((name) => name.trim().toLowerCase() === target)) {
        return 2;
    }
    const hit = artists.some(
        (name) =>
            name.includes(originArtist) ||
            (name.length >= 2 && originArtist.includes(name)),
    );
    return hit ? 1 : 0;
}

// 候选与原曲是否出自同一位歌手
function isSameArtist(song, origin) {
    return artistMatchLevel(song, origin) > 0;
}

// 标题里是不是带伴奏标记
function instrumentalKind(title) {
    const text = String(title || '').toLowerCase();
    if (INSTRUMENTAL_MARKERS.some((marker) => text.includes(marker.toLowerCase()))) {
        return 'instrumental';
    }
    if (
        INSTRUMENTAL_LIKE_MARKERS.some((marker) =>
            text.includes(marker.toLowerCase()),
        )
    ) {
        return 'like';
    }
    return '';
}

// 是不是卡拉OK伴唱：人声被分离出来当引导声
function isKaraokeTitle(title) {
    const text = String(title || '').toLowerCase();
    return KARAOKE_MARKERS.some((marker) => text.includes(marker.toLowerCase()));
}

// 歌名或专辑名带伴唱标记都算伴唱资源
function isKaraokeSong(song) {
    if (isKaraokeTitle(song?.name)) {
        return true;
    }
    return isKaraokeTitle(songAlbum(song)?.name);
}

// 网易云的 MV 标记：mvid 大于 0 说明这首歌配了 MV
function hasMvResource(song) {
    if (!song) {
        return false;
    }
    const mvid = Number(song.mvid || 0);
    if (mvid > 0) {
        return true;
    }
    const mvId = Number(song.mv?.id || 0);
    return mvId > 0;
}

// 去掉标题里的伴奏修饰，剩下的才是原曲名
function stripInstrumentalTags(title) {
    let text = String(title || '');
    // 括号里的伴奏标记整段去掉
    text = text.replace(/[（(\[【][^）)\]】]*[）)\]】]/g, (part) =>
        instrumentalKind(part) ? '' : part,
    );
    // 裸露的标记词
    INSTRUMENTAL_MARKERS.concat(INSTRUMENTAL_LIKE_MARKERS).forEach((marker) => {
        text = text.split(marker).join(' ').split(marker.toLowerCase()).join(' ');
    });
    return text.replace(/\s+/g, ' ').trim();
}

// 去掉伴奏标记后，歌名是否还对得上原曲
function instrumentalTitleMatches(originTitle, songName) {
    const origin = normalizeTitle(stripInstrumentalTags(originTitle));
    const candidate = normalizeTitle(stripInstrumentalTags(songName));
    if (!origin || !candidate) {
        return false;
    }
    if (origin === candidate) {
        return true;
    }
    if (origin.length < 2 || candidate.length < 2) {
        return false;
    }
    return candidate.startsWith(origin) || candidate.includes(origin);
}

// 单个引擎的一次检索。区分「引擎被拦」与「确实没有匹配」：
// 前者要换引擎，后者是正常的空结果。
async function searchByEngine(engine, query, limit, offset) {
    try {
        const data = await request(engine.path, engine.params(query, limit, offset));
        const songs = data?.result?.songs;
        if (!Array.isArray(songs)) {
            return {
                ok: false,
                engine: engine.name,
                message: data?.msg || `code=${data?.code}`,
            };
        }
        return { ok: true, engine: engine.name, songs, total: Number(data?.result?.songCount) || 0 };
    } catch (e) {
        return { ok: false, engine: engine.name, message: e?.message || String(e) };
    }
}

// 合并两个引擎的同一首歌：各引擎字段名不同，缺什么补什么。
function mergeSong(base, extra) {
    const merged = { ...base };
    Object.keys(extra).forEach((key) => {
        if (merged[key] === undefined) {
            merged[key] = extra[key];
        }
    });
    return merged;
}

/**
 * 境内聚合通道（GD音乐台）检索。
 *
 * 只在网易云直连的四个引擎全部拿不到结果时才启用 ——
 * 桌面端在国内，直连又快又准，没必要多打一次聚合 API；
 * 网页版服务端在海外，GD音乐台会被 Cloudflare 拦成 403，
 * 这一步会很快失败，交给后面的 QQ 与酷狗顶上。
 */
async function searchViaAggregator(query, limit) {
    // 刚刚才成功用过就先不碰 —— 安静一段时间后的第一次请求才必成功
    if (gdInCooldown()) {
        return { ok: false, engine: 'GD音乐台', message: '冷却中，稍后再试' };
    }
    try {
        const songs = await gdSearch(query, limit);
        if (!songs.length) {
            return { ok: false, engine: 'GD音乐台', message: '限流或无结果' };
        }
        // GD音乐台的搜索结果没有时长，用网易云详情接口补齐
        // （详情接口对境外 IP 是开放的），否则下游的整轨判定无从下手
        const enriched = await gdResolveDuration(songs);
        return { ok: true, engine: 'GD音乐台', songs: enriched, total: enriched.length };
    } catch (e) {
        return { ok: false, engine: 'GD音乐台', message: e?.message || String(e) };
    }
}

/**
 * 网易云官方检索：四个引擎并发。
 *
 * 单独拆出来是因为它有两种用法：
 * 搜索时它就是主力，找完整版时它要和别的来源合并。
 */
async function searchNeteaseOfficial(query, limit, offset) {
    const merged = new Map();
    const errors = [];
    let primaryOk = 0;
    let total = 0;

    const collect = (songs) => {
        for (const song of songs) {
            if (!song?.id) {
                continue;
            }
            const id = String(song.id);
            const previous = merged.get(id);
            merged.set(id, previous ? mergeSong(previous, song) : song);
        }
    };

    const primary = await Promise.all(
        SEARCH_ENGINES.map((engine) => searchByEngine(engine, query, limit, offset)),
    );
    for (const result of primary) {
        if (!result.ok) {
            errors.push(`${result.engine}: ${result.message}`);
            continue;
        }
        primaryOk += 1;
        total = Math.max(total, result.total || 0);
        collect(result.songs);
    }

    if (!primaryOk) {
        const fallback = await Promise.all(
            FALLBACK_SEARCH_ENGINES.map((engine) =>
                searchByEngine(engine, query, limit, offset),
            ),
        );
        for (const result of fallback) {
            if (!result.ok) {
                errors.push(`${result.engine}: ${result.message}`);
                continue;
            }
            total = Math.max(total, result.total || 0);
            collect(result.songs);
        }
    }

    return { songs: Array.from(merged.values()), total, errors };
}

/**
 * 跑一个非网易云的来源，失败也返回结构化结果。
 */
async function searchViaChannel(name, fn) {
    try {
        const songs = await fn();
        if (!songs.length) {
            return { ok: false, channel: name, songs: [], message: '无结果' };
        }
        return { ok: true, channel: name, songs, total: songs.length };
    } catch (e) {
        return {
            ok: false,
            channel: name,
            songs: [],
            message: e?.message || String(e),
        };
    }
}

/**
 * 同一首歌在不同来源里常有重复条目（同一首歌被翻录过多次）。
 * 歌名与歌手都一样的算同一首，只留先来的那个。
 */
function dedupeBySong(songs) {
    const seen = new Set();
    const out = [];
    for (const song of songs) {
        const key = [
            normalizeTitle(song?.name),
            songArtists(song)
                .map((name) => name.toLowerCase())
                .join('/'),
        ].join('|');
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);
        out.push(song);
    }
    return out;
}

/**
 * 多源检索。
 *
 * 顺序：网易云官方 → 境内聚合（GD音乐台）→ QQ音乐 → 酷狗。
 *
 * - 桌面端在国内，网易云官方第一个就命中，行为与从前完全一致；
 * - 网页版服务端在海外，网易云官方被风控，就依次退到后面的来源，
 *   因此**不需要桌面端开着当中继**。
 *
 * @param merge true 时把各来源的结果合并（找完整版时用，跨源候选更有价值）；
 *               false 时只用第一个有结果的来源（搜索时用，避免同一个平台出现两遍）。
 */
async function searchMulti(query, limit, offset = 0, merge = false) {
    const cacheKey = `${query}|${limit}|${offset}|${merge ? 'merge' : 'single'}`;
    const cached = readCache(searchCache, cacheKey);
    if (cached) {
        return cached;
    }

    const errors = [];
    let songs = [];
    let total = 0;

    // 1. 网易云官方
    const official = await searchNeteaseOfficial(query, limit, offset);
    errors.push(...official.errors);
    total = Math.max(total, official.total || 0);
    songs = official.songs;

    // 2. 境内聚合（GD音乐台）—— 网易云官方一个都没搜到时才用
    if (!songs.length) {
        const aggregated = await searchViaAggregator(query, limit);
        if (!aggregated.ok) {
            errors.push(`${aggregated.engine}: ${aggregated.message}`);
        } else {
            total = Math.max(total, aggregated.total || 0);
            songs = aggregated.songs;
        }
    }

    // 3. QQ 音乐与酷狗
    //    合并模式下只有网易云给的结果太少时才补跑 ——
    //    桌面端网易云本来就准，补跑只会白白拖慢；
    //    网页版服务端网易云被风控，一个都搜不到，就靠这两个来源顶上。
    // 找完整版/自动换源时必须合并所有源：网易云搜得到不代表其音源可播，
    // QQ/酷狗同曲往往才是真正能播放的候选。普通搜索仍只用第一个有结果的源。
    const needMoreSources = merge || !songs.length;
    if (needMoreSources) {
        // QQ 音乐与酷狗之间没有依赖，并发跑 ——
        // 原来是串行，白白多花一个源的往返时间。
        const [qq, kg] = await Promise.all([
            searchViaChannel('QQ音乐', () => searchQq(query, limit)),
            searchViaChannel('酷狗', () => searchKugou(query, limit)),
        ]);
        if (!qq.ok) {
            errors.push(`${qq.channel}: ${qq.message}`);
        }
        if (!kg.ok) {
            errors.push(`${kg.channel}: ${kg.message}`);
        }
        if (merge) {
            songs = songs.concat(qq.songs, kg.songs);
        } else if (!songs.length) {
            songs = qq.songs.length ? qq.songs : kg.songs;
        }
    }

    const result = {
        songs: dedupeBySong(songs),
        total,
        errors,
        allFailed: !songs.length && errors.length > 0,
    };
    return writeCache(searchCache, cacheKey, result);
}

/**
 * 合并模式下，网易云的结果少于这个数才去补跑别的来源。
 *
 * 桌面端网易云直连就能搜到足够多的候选，补跑 QQ 与酷狗只是白白拖慢；
 * 网页版服务端网易云被风控，一条都搜不到，就得靠它们顶上。
 */
const MERGE_SOURCE_THRESHOLD = 5;

/** 每个来源最多试多少个候选。逐个取链的来源不能全量试 */
const CANDIDATE_QUOTA = { ne: 25, qq: 10, kg: 12 };

/**
 * 取链分批的大小。
 *
 * 候选已经按相关性排好序，排在前面的那几个最可能就是整轨。
 * 一批一批取，攒够整轨就停，不必把几十个候选挨个查一遍播放地址。
 */
const SOURCE_BATCH_SIZE = 12;

/**
 * 确认到多少条整轨就停手。
 *
 * 5 条足够「搜索完整播放版本」弹窗给出可选项，
 * 而排在最前面的那批候选本来就是最可能命中的那些。
 */
const ENOUGH_FULL_TRACKS = 5;

/**
 * 境内聚合通道最多送几个 id 进去。
 *
 * 它串行、每首 4~8 秒，而且实测经常是坏的（返回空 / 503）。
 * 排在后面的候选本来就不如前面的有希望，送进去只是白等。
 */
const AGGREGATOR_LIMIT = 4;

/**
 * 境内聚合通道的总时间预算（毫秒）。超了就放弃这一层。
 */
const AGGREGATOR_BUDGET = 10000;

/**
 * 已经找到这么多条整轨之后，就别再碰聚合通道了。
 *
 * 聚合通道只能救网易云的 VIP 曲目（境外 IP 官方接口给不出直链，
 * 国内则是 VIP 歌要登录），救不了 QQ 与酷狗。
 * 既然已经命中了整轨，再花十几秒去多凑几条只是拖慢整体响应 ——
 * 「搜索完整播放版本」弹窗要的是可选项，自动换完整版要的是命中一个。
 */
const AGGREGATOR_MIN_FULL_TRACKS = 2;

/**
 * 按来源限量取候选。
 *
 * 网易云是批量接口，试 25 个也就一两次请求；
 * QQ 与酷狗只能一个个取，试太多会拖垮整体耗时。
 */
function limitCandidates(songs) {
    // 按来源轮询，避免前排被网易云占满，QQ/酷狗候选永远进不了取链批次。
    const groups = { ne: [], qq: [], kg: [] };
    for (const song of songs) {
        const source = parseSourceId(song?.id).source;
        if (groups[source] && groups[source].length < CANDIDATE_QUOTA[source]) {
            groups[source].push(song);
        }
    }
    const out = [];
    let added = true;
    while (added) {
        added = false;
        for (const source of ['ne', 'qq', 'kg']) {
            if (groups[source].length) {
                out.push(groups[source].shift());
                added = true;
            }
        }
    }
    return out;
}

/**
 * 把候选按来源分组。
 */
function groupCandidates(songs) {
    const groups = { ne: [], qq: [], kg: [] };
    for (const song of songs || []) {
        const parsed = parseSourceId(song?.id);
        if (!parsed.nativeId) {
            continue;
        }
        if (groups[parsed.source]) {
            groups[parsed.source].push({
                song,
                nativeId: parsed.nativeId,
                source: parsed.source,
            });
        }
    }
    return groups;
}

/**
 * 第一层：网易云官方的批量接口。
 *
 * 一次请求能查 25 个 id，是整条链路里最便宜的一步。
 */
async function fetchOfficialSources(groups, sources) {
    if (!groups.ne.length) {
        return;
    }
    const ids = groups.ne.map((it) => it.nativeId);
    for (let i = 0; i < ids.length; i += ID_CHUNK_SIZE) {
        const chunk = ids.slice(i, i + ID_CHUNK_SIZE);
        try {
            const data = await request('/api/song/enhance/player/url', {
                ids: JSON.stringify(chunk),
                br: CHECK_BR,
            });
            for (const item of data?.data || []) {
                sources.set(String(item.id), {
                    url: toHttps(String(item.url || '')),
                    time: Number(item.time || 0),
                    size: Number(item.size || 0),
                    br: Number(item.br || CHECK_BR),
                });
            }
        } catch (e) {
            // 这一批取不到就交给聚合通道兜底
        }
    }
}

/**
 * 第二层：QQ 音乐与酷狗。
 *
 * 只能逐个取，但两个源之间没有依赖 —— 合成一批一起跑，
 * 比先 QQ 再酷狗的两段串行快一倍。
 */
async function fetchThirdPartySources(groups, sources) {
    await mapWithLimit(
        [...groups.qq, ...groups.kg],
        6,
        async (it) => {
            const source =
                it.source === 'qq'
                    ? await fetchQqSource(it.nativeId, 'standard')
                    : await fetchKugouSource(it.nativeId);
            if (source?.url) {
                sources.set(String(it.song.id), source);
            }
        },
    );
}

/**
 * 第三层：境内聚合通道（Meting / GD音乐台）。
 *
 * 这是最慢的一层，也是最不可靠的一层：
 * - 它串行发请求，一首歌 4~8 秒；
 * - 实测（2026-12-01）Meting 返回空响应、GD音乐台的网易云通道 503，
 *   等于每个 id 白等好几秒却什么也换不到。
 *
 * 所以只有前两层都没凑够整轨时才走它，而且**限量限时**：
 * 送进去的 id 越多越慢，而排在后面的候选本来就不如前面的有希望。
 *
 * @param budget 这一层可以花掉的总时间（毫秒）
 */
async function fetchAggregatorSources(groups, sources, budget = AGGREGATOR_BUDGET) {
    const missing = groups.ne
        .filter((it) => !sources.get(it.nativeId)?.url)
        .slice(0, AGGREGATOR_LIMIT);
    if (!missing.length) {
        return;
    }
    const startedAt = Date.now();
    try {
        const aggregated = await aggregatedFetchPlaySources(
            missing.map((it) => it.nativeId),
            budget,
        );
        for (const [id, source] of aggregated) {
            // 不能覆盖官方接口已经给的结果：
            // 聚合通道给回来的常常是 45 秒试听，而官方给的是整轨。
            // 覆盖之后好数据被坏数据顶掉，整轨判定反而过不了。
            if (!sources.get(id)?.url && source?.url) {
                sources.set(id, source);
            }
        }
    } catch (e) {
        // 聚合通道也不通就留着空，取链时会报错
    }
}

// 整轨判定：播放地址接口的 time 字段是这段音源实际能播的时长，
// 拿它跟歌曲声明时长比最可靠；没有 time 时退回按字节数反推。
function isFullTrack(song, source) {
    if (!source?.url) {
        return false;
    }
    const duration = songDurationMs(song);
    const playable = Number(source.time || 0);
    if (duration > 0 && playable > 0) {
        return playable / duration >= FULL_TIME_RATIO;
    }
    if (duration <= 0 || !source.size || !source.br) {
        return false;
    }
    return source.size / (duration * (source.br / 8)) >= FULL_LENGTH_RATIO;
}

function scoreCandidate(song, origin) {
    // 歌名按归一化后比较：网易云上同一个歌名常有大小写差异
    // （「I Do It For You」vs「I Do It for You」），
    // 直接比原始字符串会把原唱版本判成「不同歌名」而被翻唱压下去。
    const name = normalizeTitle(song?.name);
    const originName = normalizeTitle(origin?.title);
    let score = 0;
    if (originName) {
        if (name === originName) {
            score += 100;
        } else if (name.includes(originName)) {
            score += 50;
        }
    }
    // 原唱歌手的版本最有用，翻唱往后排；
    // 合辑里挂了原唱名（The Romantic Orchestra / Bryan Adams）只算部分匹配。
    const artistLevel = artistMatchLevel(song, origin);
    if (artistLevel === 2) {
        score += 60;
    } else if (artistLevel === 1) {
        score += 25;
    }
    const originDuration = Number(origin?.duration || 0);
    if (originDuration > 0) {
        score -= Math.abs(songDurationMs(song) / 1000 - originDuration) / 60;
    }
    return score;
}

async function pickFullTrack(songs, origin) {
    const originId = String(origin?.id ?? '');
    const originDuration = Number(origin?.duration || 0);
    // 同一个版本常被不同用户重复上传，按「歌名+歌手+时长」去重
    const seen = new Set();
    const usable = (songs || []).filter((song) => {
        if (!song?.id || String(song.id) === originId || isNoiseVersion(song)) {
            return false;
        }
        // 明显短于原曲的片段不算这首歌的完整版
        if (originDuration > 0) {
            const duration = songDurationMs(song) / 1000;
            if (duration > 0 && duration < originDuration * MIN_DURATION_RATIO) {
                return false;
            }
        }
        const key = [
            String(song.name || ''),
            pickArtistName(song),
            Math.round(songDurationMs(song) / 1000),
        ].join('|');
        if (seen.has(key)) {
            return false;
        }
        seen.add(key);
        return true;
    });
    if (!usable.length) {
        return [];
    }
    // 先按相关性排序，再限量取链 —— 逐个取链的来源不能全量试
    usable.sort((a, b) => scoreCandidate(b, origin) - scoreCandidate(a, origin));
    const limited = limitCandidates(usable);

    /**
     * 分批取链，攒够整轨就停。
     *
     * 取链是整条链路里最贵的一步，而且各通道的代价差着两个数量级：
     *
     * | 层 | 通道 | 单次成本 |
     * | --- | --- | --- |
     * | 1 | 网易云官方批量接口 | 一次请求查 25 首 |
     * | 2 | QQ 音乐 / 酷狗 | 逐个查，可并发 |
     * | 3 | 境内聚合（Meting / GD） | 串行，每首 4~8 秒，还经常是坏的 |
     *
     * 所以按代价从低到高逐层试：**便宜的层先出结果，够数了就不碰慢的层**。
     * 以前是无条件走完三层，网易云明明已经给出了足够的整轨，
     * 还要再白等一分钟的聚合通道。
     *
     * 候选已经按相关性排好序，排在最前面的那几个最可能就是整轨，
     * 确认到足够的整轨之后就没必要把剩下的候选也挨个查一遍了。
     */
    const sources = new Map();
    const full = [];
    const collectFull = (batch) => {
        for (const song of batch) {
            if (isFullTrack(song, sources.get(String(song.id)))) {
                full.push(song);
            }
        }
    };
    for (let i = 0; i < limited.length; i += SOURCE_BATCH_SIZE) {
        const batch = limited.slice(i, i + SOURCE_BATCH_SIZE);
        const groups = groupCandidates(batch);

        // 第一层：网易云官方（一次批量请求）
        await fetchOfficialSources(groups, sources);
        collectFull(batch);
        if (full.length >= ENOUGH_FULL_TRACKS) {
            break;
        }

        // 第二层：QQ 音乐与酷狗（并发）
        await fetchThirdPartySources(groups, sources);
        collectFull(batch);
        if (full.length >= ENOUGH_FULL_TRACKS) {
            break;
        }

        // 第三层：境内聚合通道（慢且常坏，限量限时）
        // 已经命中了整轨就不碰它 —— 它救不了 QQ 与酷狗，多等十几秒
        // 换不来更多可选项，却会把响应时间拖垮。
        if (full.length < AGGREGATOR_MIN_FULL_TRACKS) {
            await fetchAggregatorSources(groups, sources);
            collectFull(batch);
            if (full.length >= ENOUGH_FULL_TRACKS) {
                break;
            }
        }
    }

    full.sort((a, b) => scoreCandidate(b, origin) - scoreCandidate(a, origin));
    return full
        .map((song) => {
            const item = toMusicItem(song);
            if (!item) {
                return null;
            }
            item.isOriginArtist = isSameArtist(song, origin);
            item.durationDelta = originDuration
                ? Math.round(Math.abs(songDurationMs(song) / 1000 - originDuration))
                : null;
            return item;
        })
        .filter(Boolean);
}

// 伴奏候选打分：歌名对得上、原唱唱的伴奏、时长接近原曲的排在前面
function scoreInstrumental(song, origin) {
    const originName = normalizeTitle(stripInstrumentalTags(origin?.title));
    const name = normalizeTitle(stripInstrumentalTags(song?.name));
    let score = 0;
    if (originName && name === originName) {
        score += 100;
    } else if (originName && name.includes(originName)) {
        score += 50;
    }
    // 原唱歌手发布的伴奏最对得上
    if (artistMatchLevel(song, origin) === 2) {
        score += 40;
    } else if (artistMatchLevel(song, origin) === 1) {
        score += 15;
    }
    // 真正的伴奏比钢琴改编更符合「唱卡拉OK」的用途
    score += instrumentalKind(song?.name) === 'instrumental' ? 20 : 5;
    // 人声可分离的伴唱、带 MV 的更合用
    if (isKaraokeSong(song)) {
        score += 30;
    }
    if (hasMvResource(song)) {
        score += 15;
    }
    const originDuration = Number(origin?.duration || 0);
    if (originDuration > 0) {
        score -= Math.abs(songDurationMs(song) / 1000 - originDuration) / 60;
    }
    return score;
}

// 挑出这首歌的伴奏版本。
// 与完整版不同，这里要求标题带伴奏标记、时长与原曲接近，
// 而且必须是完整可播的（试听片段不算「完整版伴奏」）。
async function pickInstrumentalTrack(songs, origin) {
    const originDuration = Number(origin?.duration || 0);
    const seen = new Set();
    const usable = (songs || []).filter((song) => {
        if (!song?.id) {
            return false;
        }
        if (!instrumentalKind(song.name)) {
            return false;
        }
        if (!instrumentalTitleMatches(origin?.title, song.name)) {
            return false;
        }
        if (originDuration > 0) {
            const duration = songDurationMs(song) / 1000;
            if (duration > 0) {
                if (duration < originDuration * INSTRUMENTAL_MIN_RATIO) {
                    return false;
                }
                if (duration > originDuration * INSTRUMENTAL_MAX_RATIO) {
                    return false;
                }
            }
        }
        const key = [
            String(song.name || ''),
            pickArtistName(song),
            Math.round(songDurationMs(song) / 1000),
        ].join('|');
        if (seen.has(key)) {
            return false;
        }
        seen.add(key);
        return true;
    });
    if (!usable.length) {
        return [];
    }
    // 先按相关性排序，再限量取链 —— 逐个取链的来源不能全量试
    usable.sort((a, b) => scoreInstrumental(b, origin) - scoreInstrumental(a, origin));
    const limited = limitCandidates(usable);
    // 伴奏候选同样按「便宜的层先试、够数就停」的顺序走
    const sources = new Map();
    const full = [];
    const collectFull = (batch) => {
        for (const song of batch) {
            if (isFullTrack(song, sources.get(String(song.id)))) {
                full.push(song);
            }
        }
    };
    for (let i = 0; i < limited.length; i += SOURCE_BATCH_SIZE) {
        const batch = limited.slice(i, i + SOURCE_BATCH_SIZE);
        const groups = groupCandidates(batch);
        await fetchOfficialSources(groups, sources);
        collectFull(batch);
        if (full.length >= ENOUGH_FULL_TRACKS) {
            break;
        }
        await fetchThirdPartySources(groups, sources);
        collectFull(batch);
        if (full.length >= ENOUGH_FULL_TRACKS) {
            break;
        }
        await fetchAggregatorSources(groups, sources);
        collectFull(batch);
        if (full.length >= ENOUGH_FULL_TRACKS) {
            break;
        }
    }
    full.sort((a, b) => scoreInstrumental(b, origin) - scoreInstrumental(a, origin));
    return full
        .map((song) => {
            const item = toMusicItem(song);
            if (!item) {
                return null;
            }
            item.isOriginArtist = isSameArtist(song, origin);
            item.isInstrumental = true;
            item.durationDelta = originDuration
                ? Math.round(Math.abs(songDurationMs(song) / 1000 - originDuration))
                : null;
            // 卡拉OK伴唱：人声可以分离，唱起来最合用
            item.isKaraoke = isKaraokeSong(song);
            // 这首歌在网易云上配了 MV
            item.hasMv = hasMvResource(song);
            return item;
        })
        .filter(Boolean);
}

// 伴奏检索词：原曲名后面缀上「伴奏」，
// 再补几条 instrumental / karaoke，英文平台的伴奏往往用英文标，
// 卡拉OK、伴唱这些词搜出来的才是真正能分开唱的版本。
function buildInstrumentalQueries(title, artist) {
    const queries = [];
    const base = stripInstrumentalTags(title) || title;
    queries.push(`${base} 伴奏`);
    if (base !== title) {
        queries.push(`${title} 伴奏`);
    }
    if (artist && !normalizeTitle(title).includes(normalizeTitle(artist))) {
        queries.push(`${base} ${artist} 伴奏`);
    }
    queries.push(`${base} instrumental`);
    queries.push(`${base} karaoke`);
    queries.push(`${base} 卡啦OK`);
    queries.push(`${base} 伴唱`);
    return queries.filter(
        (query, index) => query && queries.indexOf(query) === index,
    );
}

// 只按歌名搜会大量漏掉原唱（翻唱挤在前面），
// 因此组合「干净歌名 / 原歌名 / 歌名+歌手 / 歌手名」多种查询。
function buildQueries(title, artist) {
    const queries = [];
    const clean = stripDecoration(title);
    if (clean && clean !== title) {
        queries.push(clean);
    }
    queries.push(title);
    // 检索词里已经带了歌手名就不用再拼一次，白白多打一次接口
    if (artist && !normalizeTitle(title).includes(normalizeTitle(artist))) {
        queries.push(`${title} ${artist}`);
    }
    return queries.filter(
        (query, index) => query && queries.indexOf(query) === index,
    );
}

/* ---------------------------- 专辑 / 歌手 / 歌单 ---------------------------- */

/**
 * 搜索页的「专辑 / 作者 / 歌单」三个标签页，
 * 按插件声明的 supportedSearchType 列出检索源。
 *
 * 各平台的接口能力并不一样，这里的取舍：
 *
 * - **网易云官方**：三个类型都支持，详情接口也齐（专辑 / 歌手 / 歌单），
 *   国内直连最准；海外会被风控挡掉，这时退到下面两个来源；
 * - **QQ 音乐**：专辑能搜（smartbox 分区），但没有歌单检索，
 *   歌手的歌曲列表接口也已下线（v8 接口 404、musicu 接口要签名），
 *   所以 QQ 只用于专辑；
 * - **酷狗**：专辑、歌手、歌单都能搜，三者的详情接口也都在，
 *   是海外环境下最完整的兜底。
 *
 * 专辑 / 歌手 / 歌单的 id 沿用歌曲那套来源前缀（qq: / kg:），
 * 纯数字留给网易云 —— 详情方法靠前缀就知道该走哪个平台的接口。
 */

const MEDIA_SEARCH_TYPE = { album: 10, artist: 100, sheet: 1000 };

/** 非歌曲类型每页的条数 */
const MEDIA_PAGE_SIZE = 30;

/** 详情页每页的条数 */
const MEDIA_DETAIL_PAGE_SIZE = 50;

const QQ_SMARTBOX_API = 'https://c.y.qq.com/splcloud/fcgi-bin/smartbox_new.fcg';
const QQ_ALBUM_INFO_API = 'https://c.y.qq.com/v8/fcg-bin/fcg_v8_album_info_cp.fcg';

const KG_ALBUM_SEARCH_API = 'https://mobileservice.kugou.com/api/v3/search/album';
const KG_ALBUM_SONG_API = 'https://mobileservice.kugou.com/api/v3/album/song';
const KG_SINGER_SEARCH_API = 'https://mobileservice.kugou.com/api/v3/search/singer';
const KG_SINGER_INFO_API = 'https://mobileservice.kugou.com/api/v3/singer/info';
const KG_SINGER_SONG_API = 'https://mobileservice.kugou.com/api/v3/singer/song';
const KG_SPECIAL_SEARCH_API = 'https://mobileservice.kugou.com/api/v3/search/special';
const KG_SPECIAL_SONG_API = 'https://mobileservice.kugou.com/api/v5/special/song';

/** 带超时的 JSON 请求 */
async function getJson(url, params, headers, timeout) {
    const response = await axios.get(url, {
        params: params || {},
        headers: { 'user-agent': USER_AGENT, ...(headers || {}) },
        timeout: timeout || 12000,
    });
    return response?.data;
}

/** 按来源给 id 加前缀，纯数字留给网易云 */
function mediaId(source, nativeId) {
    const text = String(nativeId ?? '');
    if (source === 'qq') {
        return QQ_ID_PREFIX + text;
    }
    if (source === 'kg') {
        return KG_ID_PREFIX + text;
    }
    return text;
}

/** 本地切片：网易云的详情接口一次给全，曲目由插件自己分页 */
function paginate(list, page, pageSize) {
    const current = Math.max(1, Number(page) || 1);
    const start = (current - 1) * pageSize;
    const items = list || [];
    return {
        musicList: items.slice(start, start + pageSize),
        isEnd: start + pageSize >= items.length,
    };
}

/** 酷狗的图片地址里带 {size} 占位 */
function toKgImage(url, size = 400) {
    if (!url) {
        return '';
    }
    return String(url).replace(/\{size\}/g, String(size)).replace(/^http:\/\//, 'https://');
}

function toAlbumItem(raw, source) {
    if (!raw) {
        return null;
    }
    if (source === 'qq') {
        if (!raw.mid) {
            return null;
        }
        return {
            id: mediaId('qq', raw.mid),
            platform: PLATFORM,
            title: raw.name || '',
            artist: raw.singer || '',
            album: raw.name || '',
            artwork: toHttps(raw.pic || ''),
            description: '',
        };
    }
    if (source === 'kg') {
        if (!raw.albumid) {
            return null;
        }
        return {
            id: mediaId('kg', raw.albumid),
            platform: PLATFORM,
            title: raw.albumname || '',
            artist: raw.singername || '',
            album: raw.albumname || '',
            artwork: toKgImage(raw.imgurl),
            description: String(raw.intro || '').trim(),
            worksNum: Number(raw.songcount) || 0,
            createAt: raw.publishtime
                ? Date.parse(String(raw.publishtime).replace(/-/g, '/'))
                : undefined,
        };
    }
    if (!raw.id) {
        return null;
    }
    return {
        id: mediaId('ne', raw.id),
        platform: PLATFORM,
        title: raw.name || '',
        artist: raw.artist?.name || (raw.alias || [])[0] || '',
        album: raw.name || '',
        artwork: toHttps(raw.picUrl || raw.blurPicUrl || ''),
        description: raw.description || raw.briefDesc || '',
        worksNum: Number(raw.size) || 0,
        createAt: raw.publishTime || undefined,
    };
}

function toArtistItem(raw, source, profile) {
    if (!raw) {
        return null;
    }
    let nativeId = '';
    let name = '';
    let avatar = '';
    let worksNum = 0;
    let description = '';

    if (source === 'qq') {
        nativeId = raw.mid;
        name = raw.name || '';
        avatar = toHttps(raw.pic || '');
    } else if (source === 'kg') {
        nativeId = raw.singerid;
        name = raw.singername || '';
        avatar = toKgImage(raw.imgurl);
        worksNum = Number(profile?.worksNum) || 0;
        description = String(profile?.description || '');
    } else {
        nativeId = raw.id;
        name = raw.name || '';
        avatar = toHttps(raw.picUrl || raw.img1v1Url || '');
        worksNum = Number(raw.musicSize) || 0;
        description = raw.briefDesc || '';
    }
    if (!nativeId) {
        return null;
    }
    return {
        id: mediaId(source, nativeId),
        platform: PLATFORM,
        // 歌手卡片读的是 name / avatar，老字段 title / artwork 也一并给上
        name,
        avatar,
        title: name,
        artist: name,
        artwork: avatar,
        description,
        worksNum,
    };
}

function toSheetItem(raw, source) {
    if (!raw) {
        return null;
    }
    if (source === 'kg') {
        if (!raw.specialid) {
            return null;
        }
        return {
            id: mediaId('kg', raw.specialid),
            platform: PLATFORM,
            // specialname 才是歌单名，nickname 是创建者昵称
            title: raw.specialname || raw.nickname || '',
            artist: raw.nickname || raw.singername || '',
            artwork: toKgImage(raw.imgurl),
            description: String(raw.intro || '').trim(),
            worksNum: Number(raw.songcount) || 0,
            playCount: Number(raw.playcount) || Number(raw.collectcount) || 0,
            createAt: raw.publishtime
                ? Date.parse(String(raw.publishtime).replace(/-/g, '/'))
                : undefined,
        };
    }
    if (!raw.id) {
        return null;
    }
    return {
        id: mediaId('ne', raw.id),
        platform: PLATFORM,
        title: raw.name || '',
        artist: raw.creator?.nickname || '',
        artwork: toHttps(raw.coverImgUrl || raw.picUrl || ''),
        description: raw.description || '',
        worksNum: Number(raw.trackCount) || 0,
        playCount: Number(raw.playCount || raw.subscribedCount) || 0,
        createAt: raw.createTime || raw.updateTime || undefined,
    };
}

/** QQ 专辑里的歌曲 */
function qqSongToMusicItem(song) {
    if (!song || !song.songmid) {
        return null;
    }
    const artists = (song.singer || [])
        .map((item) => String(item?.name || ''))
        .filter(Boolean)
        .join(' / ');
    return {
        id: QQ_ID_PREFIX + String(song.songmid),
        platform: PLATFORM,
        title: String(song.songname || '未知歌曲'),
        artist: artists || '未知歌手',
        album: String(song.albumname || ''),
        artwork: toHttps(song.albumpic || ''),
        duration: Math.round(Number(song.interval) || 0),
    };
}

/** 酷狗的歌曲只有 "歌手 - 歌名" 这种拼接字段 */
function kgSongToMusicItem(song) {
    if (!song || !song.hash) {
        return null;
    }
    const filename = String(song.filename || '');
    const parts = filename.split(' - ');
    const artist = parts.length > 1 ? parts[0].trim() : '';
    const title = parts.length > 1 ? parts.slice(1).join(' - ').trim() : filename.trim();
    return {
        id: KG_ID_PREFIX + String(song.hash),
        platform: PLATFORM,
        title: title || '未知歌曲',
        artist: artist || '未知歌手',
        album: String(song.album_name || ''),
        artwork: toKgImage(song.imgurl),
        duration: Math.round(Number(song.duration) || 0),
    };
}

/** 网易云官方的专辑 / 歌手 / 歌单检索 */
async function searchNeteaseMedia(query, type, limit, offset) {
    const data = await request('/api/search/get/web', {
        s: query,
        type: MEDIA_SEARCH_TYPE[type],
        offset,
        limit,
        total: true,
        csrf_token: '',
    });
    const result = data?.result;
    if (!result) {
        // 海外 IP 会被风控挡掉，这里返回 code=-462
        throw new Error(data?.msg || `code=${data?.code}`);
    }
    let raw = [];
    let total = 0;
    if (type === 'album') {
        raw = result.albums || [];
        total = Number(result.albumCount) || 0;
    } else if (type === 'artist') {
        raw = result.artists || [];
        total = Number(result.artistCount) || 0;
    } else {
        raw = result.playlists || [];
        total = Number(result.playlistCount) || 0;
    }
    const mapper =
        type === 'album'
            ? toAlbumItem
            : type === 'artist'
                ? toArtistItem
                : toSheetItem;
    return {
        data: raw.map((item) => mapper(item, 'ne')).filter(Boolean),
        total,
    };
}

/** QQ smartbox 的分区检索（album / singer） */
async function searchQqSmartbox(query, section) {
    const data = await getJson(
        QQ_SMARTBOX_API,
        {
            key: query,
            format: 'json',
            inCharset: 'utf8',
            outCharset: 'utf-8',
        },
        { referer: 'https://y.qq.com/' },
    );
    return data?.data?.[section]?.itemlist || [];
}

/** 酷狗的专辑 / 歌手 / 歌单检索 */
async function searchKugouMedia(query, type, page) {
    const url =
        type === 'album'
            ? KG_ALBUM_SEARCH_API
            : type === 'artist'
                ? KG_SINGER_SEARCH_API
                : KG_SPECIAL_SEARCH_API;
    const data = await getJson(
        url,
        { keyword: query, page, pagesize: MEDIA_PAGE_SIZE },
        { referer: 'https://www.kugou.com/' },
    );
    if (type === 'artist') {
        return {
            list: Array.isArray(data?.data) ? data.data : [],
            total: Number(data?.data?.total) || 0,
        };
    }
    return {
        list: data?.data?.info || [],
        total: Number(data?.data?.total) || 0,
    };
}

/** 酷狗的歌手搜索只给 id 与名字，头像与简介要单独取 */
async function fetchKgSingerProfile(singerid) {
    const data = await getJson(
        KG_SINGER_INFO_API,
        { singerid: String(singerid) },
        { referer: 'https://www.kugou.com/' },
        8000,
    ).catch(() => null);
    const info = data?.data;
    if (!info) {
        return null;
    }
    return {
        avatar: toKgImage(info.imgurl),
        description: String(info.intro || info.profile || '').trim(),
        worksNum: Number(info.songcount) || 0,
    };
}

/**
 * 专辑 / 歌手 / 歌单的检索。
 *
 * 多源合并：网易云官方、QQ 音乐（只有专辑）、酷狗各取一页，按 id 去重后一起返回。
 *
 * 三个源并发跑，互不阻塞：
 * - 网易云检索是按 IP 分级风控的，境外 IP 会被整片挡成 code=-462，
 *   这时酷狗 / QQ 的结果照常出现，不会让整栏空白；
 * - 境内 IP 网易云正常，酷狗的结果是额外补充，两个平台的歌单一起给。
 */
async function searchMedia(query, page, type) {
    const current = Math.max(1, Number(page) || 1);
    const offset = (current - 1) * MEDIA_PAGE_SIZE;
    const errors = [];

    const [neteaseRes, qqRes, kugouRes] = await Promise.all([
        searchNeteaseMedia(query, type, MEDIA_PAGE_SIZE, offset)
            .then((result) => ({ ok: true, result }))
            .catch((e) => ({ ok: false, error: e })),
        type === 'album'
            ? searchQqSmartbox(query, 'album')
                  .then((list) => ({ ok: true, list }))
                  .catch((e) => ({ ok: false, error: e }))
            : Promise.resolve({ ok: true, list: [] }),
        searchKugouMedia(query, type, current)
            .then((result) => ({ ok: true, result }))
            .catch((e) => ({ ok: false, error: e })),
    ]);

    const collected = [];
    /** 还有下一页的源数量，全部耗尽才算到底 */
    let alive = 0;

    // 1. 网易云官方
    if (neteaseRes.ok) {
        const { result } = neteaseRes;
        collected.push(...result.data);
        if (result.data.length >= MEDIA_PAGE_SIZE) {
            alive++;
        }
    } else {
        errors.push(`网易云: ${neteaseRes.error?.message || neteaseRes.error}`);
    }

    // 2. QQ 音乐（只有专辑；歌手与歌单这两块它没有可用的接口）
    if (qqRes.ok && qqRes.list.length) {
        collected.push(
            ...qqRes.list.map((item) => toAlbumItem(item, 'qq')).filter(Boolean),
        );
    } else if (!qqRes.ok) {
        errors.push(`QQ音乐: ${qqRes.error?.message || qqRes.error}`);
    }

    // 3. 酷狗
    if (kugouRes.ok) {
        const { result } = kugouRes;
        const mapper =
            type === 'album'
                ? toAlbumItem
                : type === 'artist'
                    ? toArtistItem
                    : toSheetItem;
        const data = result.list.map((item) => mapper(item, 'kg')).filter(Boolean);
        if (data.length) {
            if (type === 'artist') {
                // 补头像与简介：只补前几个，别把接口打太狠
                await Promise.all(
                    data.slice(0, 6).map(async (item) => {
                        const profile = await fetchKgSingerProfile(
                            parseSourceId(item.id).nativeId,
                        );
                        if (!profile) {
                            return;
                        }
                        item.avatar = profile.avatar || item.avatar;
                        item.artwork = profile.avatar || item.artwork;
                        item.description = profile.description || item.description;
                        item.worksNum = profile.worksNum || item.worksNum;
                    }),
                );
            }
            collected.push(...data);
            if (data.length >= MEDIA_PAGE_SIZE) {
                alive++;
            }
        }
    } else {
        errors.push(`酷狗: ${kugouRes.error?.message || kugouRes.error}`);
    }

    if (!collected.length) {
        if (errors.length) {
            throw new Error(`搜索接口暂时不可用：${errors.join('; ')}`);
        }
        return { data: [], isEnd: true };
    }

    // 三个源的 id 前缀不同（纯数字 / qq: / kg:），按 id 去重即可
    const seen = new Set();
    const data = collected.filter((item) => {
        const key = String(item.id);
        if (seen.has(key)) {
            return false;
        }
        seen.add(key);
        return true;
    });

    return {
        data,
        isEnd: alive === 0,
    };
}

/** 专辑详情：按 id 前缀分发到对应平台 */
async function fetchAlbumDetail(albumItem, page) {
    const parsed = parseSourceId(albumItem?.id);
    const current = Math.max(1, Number(page) || 1);

    if (parsed.source === 'qq') {
        const data = await getJson(
            QQ_ALBUM_INFO_API,
            { albummid: parsed.nativeId, format: 'json' },
            { referer: 'https://y.qq.com/' },
        );
        const list = data?.data?.list || [];
        const musicList = list.map(qqSongToMusicItem).filter(Boolean);
        const sliced = paginate(musicList, current, MEDIA_DETAIL_PAGE_SIZE);
        return {
            albumItem: {
                ...albumItem,
                artwork: toHttps(data?.data?.pic || '') || albumItem?.artwork,
                worksNum: musicList.length,
            },
            musicList: sliced.musicList,
            isEnd: sliced.isEnd,
        };
    }

    if (parsed.source === 'kg') {
        const data = await getJson(
            KG_ALBUM_SONG_API,
            {
                albumid: parsed.nativeId,
                page: current,
                pagesize: MEDIA_DETAIL_PAGE_SIZE,
            },
            { referer: 'https://www.kugou.com/' },
        );
        const list = data?.data?.info || [];
        const musicList = list.map(kgSongToMusicItem).filter(Boolean);
        const total = Number(data?.data?.total) || 0;
        return {
            albumItem: { ...albumItem, worksNum: musicList.length },
            musicList,
            isEnd:
                current * MEDIA_DETAIL_PAGE_SIZE >= total ||
                musicList.length < MEDIA_DETAIL_PAGE_SIZE,
        };
    }

    // 网易云
    const detail = await request(
        '/api/album/' + encodeURIComponent(parsed.nativeId),
    );
    const album = detail?.album || {};
    const musicList = (album.songs || []).map(toMusicItem).filter(Boolean);
    const sliced = paginate(musicList, current, MEDIA_DETAIL_PAGE_SIZE);
    return {
        albumItem: { ...albumItem, ...(toAlbumItem(album, 'ne') || {}) },
        musicList: sliced.musicList,
        isEnd: sliced.isEnd,
    };
}

/** 歌手页的作品：type 为 music 时是歌曲，为 album 时是专辑 */
async function fetchArtistWorks(artistItem, page, type) {
    const parsed = parseSourceId(artistItem?.id);
    const current = Math.max(1, Number(page) || 1);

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
                pagesize: MEDIA_DETAIL_PAGE_SIZE,
            },
            { referer: 'https://www.kugou.com/' },
        );
        const list = data?.data?.info || [];
        const total = Number(data?.data?.total) || 0;
        const musicList = list.map(kgSongToMusicItem).filter(Boolean);
        return {
            data: musicList,
            isEnd:
                current * MEDIA_DETAIL_PAGE_SIZE >= total ||
                musicList.length < MEDIA_DETAIL_PAGE_SIZE,
        };
    }

    // 网易云
    if (type === 'album') {
        // 歌手的专辑走另一个接口，/api/artist/<id> 只给热门歌曲
        const detail = await request(
            '/api/artist/albums/' + encodeURIComponent(parsed.nativeId),
            { limit: MEDIA_DETAIL_PAGE_SIZE, offset: (current - 1) * MEDIA_DETAIL_PAGE_SIZE },
        );
        const albums = (detail?.hotAlbums || [])
            .map((item) => toAlbumItem(item, 'ne'))
            .filter(Boolean);
        return {
            data: albums,
            isEnd: detail?.more === false || albums.length < MEDIA_DETAIL_PAGE_SIZE,
        };
    }
    const detail = await request(
        '/api/artist/' + encodeURIComponent(parsed.nativeId),
    );
    // hotSongs 与 artist 平级，不在 artist 里面
    const songs = (detail?.hotSongs || []).map(toMusicItem).filter(Boolean);
    const sliced = paginate(songs, current, MEDIA_DETAIL_PAGE_SIZE);
    return { data: sliced.musicList, isEnd: sliced.isEnd };
}

/** 歌单详情：按 id 前缀分发到对应平台 */
async function fetchSheetDetail(sheetItem, page) {
    const parsed = parseSourceId(sheetItem?.id);
    const current = Math.max(1, Number(page) || 1);

    if (parsed.source === 'kg') {
        const data = await getJson(
            KG_SPECIAL_SONG_API,
            {
                specialid: parsed.nativeId,
                page: current,
                pagesize: MEDIA_DETAIL_PAGE_SIZE,
            },
            { referer: 'https://www.kugou.com/' },
        );
        const list = data?.data?.info || [];
        const total = Number(data?.data?.total) || 0;
        const musicList = list.map(kgSongToMusicItem).filter(Boolean);
        return {
            sheetItem: {
                ...sheetItem,
                worksNum: total || musicList.length,
            },
            musicList,
            isEnd:
                current * MEDIA_DETAIL_PAGE_SIZE >= total ||
                musicList.length < MEDIA_DETAIL_PAGE_SIZE,
        };
    }

    // 网易云
    const detail = await request('/api/playlist/detail', {
        id: parsed.nativeId,
    });
    const playlist = detail?.result || detail?.playlist || {};
    const musicList = (playlist.tracks || []).map(toMusicItem).filter(Boolean);
    const sliced = paginate(musicList, current, MEDIA_DETAIL_PAGE_SIZE);
    return {
        sheetItem: { ...sheetItem, ...(toSheetItem(playlist, 'ne') || {}) },
        musicList: sliced.musicList,
        isEnd: sliced.isEnd,
    };
}

module.exports = {
    platform: PLATFORM,
    // platform 是数据键，改名会让历史条目与用户变量配置失效，
    // 所以显示名单独放在 displayName 上。
    displayName: '自由音乐',
    version: '1.11.0',
    author: 'BaiduDock',
    description:
        '自由音乐：网易云 / QQ音乐 / 酷狗多源检索，只返回能整轨播放的歌曲，并可按歌名找出同一首歌的其他完整版本；唱卡拉OK 时还能找出伴奏与卡拉OK伴唱版本；专辑 / 歌手 / 歌单也是多源合并，网易云被风控挡住时仍有结果',
    cacheControl: 'no-cache',
    supportedSearchType: ['music', 'album', 'artist', 'sheet'],
    // 关联歌词时一并存下歌名与歌手，网易云没有歌词时能据此去别的平台找
    primaryKey: ['title', 'artist'],
    userVariables: [
        {
            key: 'cookie',
            name: 'Cookie',
            hint: '可选，网易云音乐 Cookie。登录后 VIP 歌曲也能整轨播放',
        },
        {
            key: 'maxQuality',
            name: '最高音质',
            hint: 'low / standard / high / super，默认为 super',
        },
    ],

    async search(query, page, type) {
        if (type === 'album' || type === 'artist' || type === 'sheet') {
            return searchMedia(String(query ?? ''), page, type);
        }
        if (type !== 'music') {
            return { isEnd: true, data: [] };
        }
        const current = Math.max(1, Number(page) || 1);
        const offset = (current - 1) * SEARCH_PAGE_SIZE;
        const { songs, total, errors, allFailed } = await searchMulti(
            String(query ?? ''),
            SEARCH_PAGE_SIZE,
            offset,
        );
        if (allFailed) {
            throw new Error(`搜索接口暂时不可用：${errors.join('; ')}`);
        }
        const data = await pickFullTrack(songs, null);
        return {
            data,
            isEnd: songs.length === 0 || (total > 0 ? offset + songs.length >= total : false),
        };
    },

    async getMusicAlternatives(musicItem, page, keyword) {
        // 用户可以自定义检索词，替换掉默认的歌名；歌手与时长基准仍取原曲
        const title = String(keyword ?? '').trim() || String(musicItem?.title || '').trim();
        const artist = String(musicItem?.artist || '').trim();
        if (!title) {
            throw new Error('缺少歌曲名');
        }

        const collected = new Map();
        const errors = [];
        let enginesAlive = false;

        /**
         * 把一轮检索的结果并进候选池。
         */
        const collect = (result) => {
            errors.push(...result.errors);
            if (result.songs.length) {
                enginesAlive = true;
            }
            for (const song of result.songs) {
                const id = String(song.id);
                const previous = collected.get(id);
                collected.set(id, previous ? mergeSong(previous, song) : song);
            }
        };

        /**
         * 几个检索词之间没有依赖，并发跑。
         *
         * 原来是一个跑完再跑下一个：墙钟时间等于所有检索词耗时之和。
         * 并发之后就是最慢的那一个，通常能省掉一半以上。
         */
        const results = await Promise.all(
            buildQueries(title, artist).map((query) =>
                // 合并模式：跨源候选才有「换完整版」的价值
                searchMulti(query, CANDIDATE_LIMIT, 0, true),
            ),
        );
        for (const result of results) {
            collect(result);
        }

        // 上面几轮仍没出现「同名且同歌手」时，再单独搜一次歌手名。
        // 歌手名检索会带进大量无关歌曲，靠歌名过滤兜住。
        const hasOrigin = Array.from(collected.values()).some(
            (song) => titleMatches(title, song.name) && isSameArtist(song, musicItem),
        );
        if (!hasOrigin && artist) {
            const result = await searchMulti(artist, CANDIDATE_LIMIT, 0, true);
            collect(result);
        }

        if (!enginesAlive && errors.length) {
            throw new Error(`搜索接口暂时不可用：${errors.join('; ')}`);
        }

        // 先按歌名相关性过滤，避免把上百条无关歌曲送去查播放地址
        let candidates = Array.from(collected.values()).filter(
            (song) => titleMatches(title, song.name),
        );
        if (!candidates.length) {
            candidates = Array.from(collected.values());
        }

        // 检索词换过了，比对时也按新歌名来，原曲的 id/歌手/时长不变
        const data = await pickFullTrack(candidates, { ...musicItem, title });
        return {
            isEnd: true,
            data: data.slice(0, ALTERNATIVE_LIMIT),
        };
    },

    /**
     * 查找这首歌的伴奏版本（唱卡拉OK 用）。
     * 与「完整版」不同，这里要的是带伴奏标记、时长与原曲接近、
     * 而且能整轨播放的伴奏，试听片段不算数。
     */
    async getMusicInstrumentals(musicItem, page, keyword) {
        const title =
            String(keyword ?? '').trim() || String(musicItem?.title || '').trim();
        const artist = String(musicItem?.artist || '').trim();
        if (!title) {
            throw new Error('缺少歌曲名');
        }

        const collected = new Map();
        for (const query of buildInstrumentalQueries(title, artist)) {
            const result = await searchMulti(query, CANDIDATE_LIMIT).catch(
                () => ({ songs: [], errors: [] }),
            );
            for (const song of result.songs || []) {
                const id = String(song.id);
                const previous = collected.get(id);
                collected.set(id, previous ? mergeSong(previous, song) : song);
            }
        }

        const candidates = Array.from(collected.values());
        const data = await pickInstrumentalTrack(candidates, {
            ...musicItem,
            title,
        });
        return {
            isEnd: true,
            data: data.slice(0, ALTERNATIVE_LIMIT),
        };
    },

    /** 专辑详情：网易云 / QQ音乐 / 酷狗，按 id 前缀分发 */
    async getAlbumInfo(albumItem, page) {
        return fetchAlbumDetail(albumItem, page);
    },

    /** 歌手页的作品：type 为 music 时取歌曲，为 album 时取专辑 */
    async getArtistWorks(artistItem, page, type) {
        return fetchArtistWorks(artistItem, page, type);
    },

    /** 歌单详情：网易云 / 酷狗 */
    async getMusicSheetInfo(sheetItem, page) {
        return fetchSheetDetail(sheetItem, page);
    },

    async getMediaSource(musicItem, quality) {
        const parsed = parseSourceId(musicItem?.id);
        if (!parsed.nativeId) {
            throw new Error('缺少歌曲 ID');
        }
        const maxQuality = String(getUserVariables().maxQuality || '').trim();
        let target = QUALITY_BITRATE[quality] ? quality : 'standard';
        if (maxQuality && QUALITY_BITRATE[maxQuality]) {
            const order = ['low', 'standard', 'high', 'super'];
            if (order.indexOf(target) > order.indexOf(maxQuality)) {
                target = maxQuality;
            }
        }

        let source = null;
        if (parsed.source === 'qq') {
            source = await fetchQqSource(parsed.nativeId, target);
        } else if (parsed.source === 'kg') {
            source = await fetchKugouSource(parsed.nativeId);
        } else {
            // 网易云：通道 A —— 官方取链接口。
            // 境外 IP 下这个接口会返回 url: null 或 code=-462，
            // 所以「取不到」不等于「没这首歌」，得再走通道 B。
            try {
                const data = await request('/api/song/enhance/player/url', {
                    ids: '[' + parsed.nativeId + ']',
                    br: QUALITY_BITRATE[target],
                });
                const item = (data?.data || [])[0] || null;
                source = item?.url
                    ? {
                          url: toHttps(String(item.url)),
                          time: Number(item.time || 0),
                          size: Number(item.size || 0),
                          br: Number(item.br || QUALITY_BITRATE[target]),
                      }
                    : null;
            } catch (e) {
                source = null;
            }
            if (!source?.url) {
                // 通道 B：境内聚合通道（先 Meting，再 GD音乐台）。
                // 返回的是 music.126.net 直链，境外可下载。
                const aggregated = await aggregatedFetchPlaySources([
                    parsed.nativeId,
                ]);
                source = aggregated.get(String(parsed.nativeId)) || null;
            }
        }
        if (!source?.url) {
            throw new Error('该歌曲暂无音源，可能需要登录或该歌曲为 VIP');
        }
        // time 是这段音源实际能播的时长。VIP 歌曲未登录时只有试听片段，
        // 登录后拿到的是整轨（fee 仍为 1），所以不能只看 fee。
        const declared = Number(musicItem?.duration || 0);
        const playable = Number(source.time || 0) / 1000;
        if (declared > 0 && playable > 0 && playable < declared * FULL_TIME_RATIO) {
            throw new Error(
                '该版本只能播放试听片段，可用「搜索完整播放版本」挑选整轨版本',
            );
        }
        return {
            url: source.url,
            headers: sourceHeaders(parsed.source),
            // 音源实际能播多久（秒）。回传上去，应用层能立刻判断
            // 「这条其实只有 30 秒」，不用等浏览器把音频播出来量。
            ...(playable > 0 ? {duration: playable} : {}),
        };
    },

    async getLyric(musicItem) {
        const parsed = parseSourceId(musicItem?.id);
        if (!parsed.nativeId) {
            throw new Error('缺少歌曲 ID');
        }
        // QQ 音乐与酷狗的候选：走各自的歌词接口，
        // 拿不到再按「歌名 + 歌手」去 QQ / LRCLIB 兜底。
        if (parsed.source === 'qq' || parsed.source === 'kg') {
            if (parsed.source === 'qq') {
                const qqLyric = await fetchQqLyric(parsed.nativeId);
                if (qqLyric && isUsableLyric(qqLyric.rawLrc)) {
                    return qqLyric;
                }
            } else {
                const kgLyric = await fetchKugouLyric(
                    musicItem?.title,
                    musicItem?.artist,
                    Number(musicItem?.duration || 0) * 1000,
                    parsed.nativeId,
                );
                if (kgLyric && isUsableLyric(kgLyric.rawLrc)) {
                    return kgLyric;
                }
            }
            const fallback = await fetchFallbackLyric(
                musicItem?.title,
                musicItem?.artist,
            );
            return fallback || { rawLrc: NO_LYRIC_LRC, translation: '' };
        }
        let rawLrc = '';
        let translation = '';
        try {
            const data = await request('/api/song/lyric', {
                id: String(parsed.nativeId),
                lv: 1,
                kv: 1,
                tv: -1,
            });
            rawLrc = data?.lrc?.lyric || '';
            translation = cleanTranslation(data?.tlyric?.lyric);
        } catch (e) {
            // 歌词接口对境外 IP 是开放的，但网络抖动时也可能失败
            rawLrc = '';
            translation = '';
        }
        if (isUsableLyric(rawLrc)) {
            return { rawLrc, translation };
        }
        // 网易云没有歌词时，先问境内聚合通道（GD音乐台）
        try {
            const aggregated = await gdFetchLyric(parsed.nativeId);
            if (isUsableLyric(aggregated)) {
                return { rawLrc: aggregated, translation: '' };
            }
        } catch (e) {
            // 取不到就继续往下走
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
};
