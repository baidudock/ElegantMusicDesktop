import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    buildBaikeUrl,
    buildBaikeLink,
    cleanBaikeText,
    extractBaikeSummary,
    lookupArtistByBaike,
    stripHtml,
    BAIKE_WAP_BASE,
    BAIKE_MOBILE_UA,
    type BaikeGet,
} from "./baike.ts";

/** 离线样本：模拟真实页面的 data-region 摘要结构 */
const SAMPLE_HTML = `<!DOCTYPE html><html><head>
<meta name="description" content="周杰伦（Jay Chou），1979年1月18日出生于台湾省新北市。">
</head><body>
<div class="index_abstract___I61b ">
<div class="index_summary__urC1H undefined" data-region="summary"> 周杰伦 （Jay Chou），1979年1月18日出生于台湾省新北市，祖籍福建省永春县， 华语流行乐男歌手 、原创音乐人、影视演员、导演、编剧，毕业于 淡江中学 1 。 讨论 演艺经历： 周杰伦自幼喜爱音乐 30 ， 后因参加选秀节目而被发掘 35 。
</div></div></body></html>`;

describe("buildBaikeUrl / buildBaikeLink", () => {
    it("构造移动端条目地址并做 URL 编码", () => {
        assert.equal(
            buildBaikeUrl("周杰伦"),
            `${BAIKE_WAP_BASE}/%E5%91%A8%E6%9D%B0%E4%BC%A6`,
        );
        assert.ok(buildBaikeUrl("Jay Chou").includes("Jay%20Chou"));
    });

    it("构造桌面端原文链接（合规回链用）", () => {
        assert.ok(buildBaikeLink("周杰伦").startsWith("https://baike.baidu.com/item/"));
    });
});

describe("stripHtml", () => {
    it("去标签并解码实体", () => {
        assert.equal(stripHtml("<p>你好&nbsp;世界&amp;测试</p>"), "你好 世界&测试");
        assert.equal(stripHtml("<script>bad()</script>ok"), "ok");
    });
});

describe("cleanBaikeText", () => {
    it("清理引用上标、「讨论」标记与中英空格", () => {
        const raw =
            "华语流行乐男歌手 、原创音乐人，毕业于 淡江中学 1 。 讨论 演艺经历： 后因参加选秀节目而被发掘 35 。";
        const out = cleanBaikeText(raw);
        assert.ok(!out.includes("讨论"));
        assert.ok(!out.includes(" 1 "));
        assert.ok(!out.includes(" 35 "));
        assert.ok(out.includes("华语流行乐男歌手、原创音乐人"));
        assert.ok(out.includes("毕业于淡江中学"));
    });

    it("保留纯英文单词间的空格", () => {
        assert.equal(
            cleanBaikeText("He is a rock band from London"),
            "He is a rock band from London",
        );
    });

    it("空串返回空串", () => {
        assert.equal(cleanBaikeText(""), "");
    });
});

describe("extractBaikeSummary", () => {
    it("从 data-region 摘要容器提取正文", () => {
        const out = extractBaikeSummary(SAMPLE_HTML);
        assert.ok(out.includes("1979年1月18日出生于台湾省新北市"));
        assert.ok(out.includes("华语流行乐男歌手、原创音乐人"));
        assert.ok(!out.includes("data-region"));
        assert.ok(!out.includes("讨论"));
    });

    it("条目不存在时返回空串", () => {
        const errHtml =
            "<!DOCTYPE html><!-- saved from url=(0034)https://baike.baidu.com/error.html -->" +
            "<html><head><title>百度百科——全球领先的中文百科全书</title></head><body>抱歉</body></html>";
        assert.equal(extractBaikeSummary(errHtml), "");
    });

    it("无摘要容器时回退到 meta description", () => {
        const html =
            "<html><head><meta name=\"description\" content=\"酷玩乐队（Coldplay），英国摇滚乐队。\"></head><body></body></html>";
        assert.equal(extractBaikeSummary(html), "酷玩乐队（Coldplay），英国摇滚乐队。");
    });

    it("空 HTML 返回空串", () => {
        assert.equal(extractBaikeSummary(""), "");
    });
});

describe("lookupArtistByBaike", () => {
    it("命中时返回摘要与原文链接", async () => {
        const get: BaikeGet = async () => SAMPLE_HTML;
        const r = await lookupArtistByBaike(get, "周杰伦");
        assert.ok(r?.summary.includes("1979年1月18日出生于台湾省新北市"));
        assert.ok(r?.link?.startsWith("https://baike.baidu.com/item/"));
    });

    it("条目不存在返回 null", async () => {
        const get: BaikeGet = async () =>
            "<html><head><title>百度百科——全球领先的中文百科全书</title></head><body>抱歉</body></html>";
        assert.equal(await lookupArtistByBaike(get, "冷门歌手"), null);
    });

    it("空名称不发请求返回 null", async () => {
        let called = 0;
        const get: BaikeGet = async () => {
            called++;
            return SAMPLE_HTML;
        };
        assert.equal(await lookupArtistByBaike(get, "  "), null);
        assert.equal(called, 0);
    });

    it("网络失败返回 null（降级）", async () => {
        const get: BaikeGet = async () => {
            throw new Error("network");
        };
        assert.equal(await lookupArtistByBaike(get, "周杰伦"), null);
    });

    it("使用移动端 UA（桌面 UA 会触发安全验证）", async () => {
        let headers: Record<string, string> = {};
        const get: BaikeGet = async (_url, h) => {
            headers = h;
            return SAMPLE_HTML;
        };
        await lookupArtistByBaike(get, "周杰伦");
        assert.equal(headers["User-Agent"], BAIKE_MOBILE_UA);
    });
});
