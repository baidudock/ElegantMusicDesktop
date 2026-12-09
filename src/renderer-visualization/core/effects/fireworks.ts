import type { IVisualizationEffect } from "../types.ts";
import { shiftHue, withAlpha } from "../color.ts";
import {
    planExplosion,
    smoothPeakPosition,
    sparkVelocity,
} from "./fireworks/pure.ts";
import { buildMelodyProfile } from "./melody/pure.ts";

interface ISpark {
    x: number;
    y: number;
    vx: number;
    vy: number;
    life: number;
    hue: number;
    size: number;
}

interface IExplosion {
    x: number;
    y: number;
    sparks: ISpark[];
}

/** 两次爆炸之间的最小间隔（毫秒）—— 免得密集节拍下炸成一片 */
const MIN_EXPLOSION_GAP = 140;

/**
 * 烟花 —— 鼓点处炸开的粒子火花。
 *
 * 早先这个效果只在节拍时炸一次，**炸点位置、粒子数、初速全是随机数** ——
 * 音乐换不换曲子，它都在同样几个地方炸同样大的烟花。
 *
 * 现在**炸点与规模由频谱决定**：
 * 最响的频段在频谱的哪一端，烟花就在画面哪一侧炸；
 * 低频越猛炸得越满，高频越多火星飞得越散；
 * 音色越亮（谱心越右），烟花的色相越偏冷。
 * 粒子自身的散布方向仍然随机 —— 那是烟花本来的随机性，
 * 但「在哪炸、炸多大」跟着音乐走。
 */
export function createFireworksEffect(): IVisualizationEffect {
    let explosions: IExplosion[] = [];
    let lastBeatAt = 0;
    /** 平滑后的峰值频段位置（炸点的横向依据） */
    let smoothedPeak = 0;
    /** 上一帧频谱（算谱流量与起音用） */
    let previousSpectrum: Uint8Array | null = null;
    /** 上一帧时间戳（毫秒） */
    let lastTimestamp = 0;

    return {
        id: "fireworks",
        nameKey: "settings.visualization.effect.fireworks",

        render(ctx, size, frame, colors) {
            const now = typeof performance !== "undefined" ? performance.now() : 0;
            const dt =
                lastTimestamp > 0 && now > lastTimestamp
                    ? Math.min(0.1, (now - lastTimestamp) / 1000)
                    : 0;
            lastTimestamp = now;

            // ── 旋律特征 ──
            const profile = buildMelodyProfile(
                frame.frequency,
                previousSpectrum,
            );
            if (frame.frequency && frame.frequency.length) {
                previousSpectrum = new Uint8Array(frame.frequency);
            }
            // 峰值位置平滑：炸点跟着旋律游走，而不是每帧乱跳
            smoothedPeak = smoothPeakPosition(
                smoothedPeak,
                profile.peakPosition,
                dt,
            );

            // 只在节拍**刚触发**时炸一次（用时间戳去重，避免每帧重复炸）
            // 用本帧已取得的 performance.now()，而不是 Date.now()：
            // 两者都是单调毫秒时钟、间隔语义相同，但前者可被审计台的假时钟
            // 控制 —— 否则两次审计运行的真实时间差会改变爆炸触发帧，
            // 把「可复现」判成失败。
            if (frame.beat > 0.5) {
                const stamp = now;
                if (stamp - lastBeatAt > MIN_EXPLOSION_GAP) {
                    lastBeatAt = stamp;

                    // **爆炸方案由音乐决定**：位置、规模、速度、色相
                    const plan = planExplosion(
                        smoothedPeak,
                        profile.low,
                        profile.mid,
                        profile.high,
                        profile.centroid,
                    );
                    const x = size.width * plan.x;
                    const y = size.height * plan.y;
                    const count = plan.count;
                    const sparks: ISpark[] = [];
                    for (let i = 0; i < count; i++) {
                        const angle =
                            (i / count) * Math.PI * 2 + (Math.random() - 0.5) * 0.3;
                        const { vx, vy } = sparkVelocity(
                            angle,
                            plan.speed * (0.55 + Math.random() * 0.75),
                        );
                        sparks.push({
                            x,
                            y,
                            vx,
                            vy,
                            life: 1,
                            hue: plan.hue + (Math.random() - 0.5) * 40,
                            size: 1.2 + Math.random() * 2,
                        });
                    }
                    explosions.push({ x, y, sparks });
                }
            }

            for (let e = explosions.length - 1; e >= 0; e--) {
                const explosion = explosions[e];
                let alive = 0;

                for (const spark of explosion.sparks) {
                    spark.x += spark.vx * 0.016;
                    spark.y += spark.vy * 0.016;
                    spark.vy += 150 * 0.016; // 重力
                    spark.vx *= 0.99;
                    spark.vy *= 0.99;
                    spark.life -= 0.008;

                    if (spark.life <= 0) {
                        continue;
                    }
                    alive++;

                    ctx.fillStyle = withAlpha(
                        shiftHue(colors.primary, spark.hue),
                        Math.max(0, Math.min(1, spark.life)) * 0.95,
                    );
                    ctx.beginPath();
                    ctx.arc(spark.x, spark.y, spark.size * spark.life, 0, Math.PI * 2);
                    ctx.fill();
                }

                if (alive === 0) {
                    explosions.splice(e, 1);
                }
            }
        },

        reset() {
            explosions = [];
            lastBeatAt = 0;
            smoothedPeak = 0;
            previousSpectrum = null;
            lastTimestamp = 0;
        },
    };
}
