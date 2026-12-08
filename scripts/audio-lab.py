#!/usr/bin/env python3
"""音频实验室：给 crossfade 人工听感验收准备素材、分析录音、渲染理想参考。

三个子命令：

  gen      生成可辨别的一对测试音源
           track-a.wav —— 440 Hz 连续正弦（代表「上一首」）
           track-b.wav —— 指纹音源：连续正弦，每 0.5 s 换一个频率，
                          频率按 [660, 880, 1320, 1760] 循环。
                          指纹的意义：任何时刻听到的频率都能反推
                          「现在播到 track-b 的第几个槽」，
                          于是「接续位置是否从头重播」可以被客观判定，
                          不再依赖人耳。
           必须是**连续**音（不是短促脉冲）：脉冲会让 B 的功率在槽内忽大忽小，
          「两路之和恒定」类判据随之失效；连续音让两路功率各自恒定，
          台阶/断层才能被干净地检测出来。

  analyze  分析立体声混音录音，输出 JSON 判据（见下方「判据口径」）
  render   渲染「理想交叉」参考 WAV，并可**注入已知缺陷**做反向对照

判据口径（为什么要这样定）：
  · 音量台阶 = 淡出窗口内 **A 带（440Hz）包络的跳变帧数**。
    A 带幅度正比于主元素音量；线性淡出时每 10ms 均匀下降约 0.0033，
    若只在 ontimeupdate（265ms）推进，就会「长时间持平 + 一次跳 0.088」。
    不用「两路之和恒定」（线性交叉固有 -3dB 凹陷），也不用整体 RMS 包络
    （会被交接静音的恢复跳变污染）。窗口严格限于淡出区间。
  · 爆音 = 样本级跳变超过正弦理论上限。
  · 断层 = 有声区**内部**的静音间隙（排除开头正常的留白）。
  · 重复起播 = 接续后指纹解出的**绝对内容位置**回退（而不是继续往前走）。

用法：
  python scripts/audio-lab.py gen --out tmp/audio-lab/audio
  python scripts/audio-lab.py render --audio-dir tmp/audio-lab/audio --out tmp/audio-lab/out/ref.wav
  python scripts/audio-lab.py render --audio-dir tmp/audio-lab/audio --out tmp/audio-lab/out/bad-step.wav --inject step
  python scripts/audio-lab.py analyze --wav tmp/audio-lab/out/capture.wav --out tmp/audio-lab/out/report.json

只依赖标准库（wave / math / array / json / argparse）。
"""

import argparse
import array
import json
import math
import os
import sys
import wave

RATE = 48000

# ---- 指纹音源参数 ----
#
# 指纹必须能唯一编码**绝对位置**，否则「是否从头重播」无法判定。
# 用 4 个频率循环（660/880/1320/1760）是不够的：
# 序列 0,1,2,3,0,1,2,3 与「播到一半又从 0 重来」在观测上完全同形，
# 重播点若落在 4 的整数倍槽位上就永远测不出来。
# 因此改为：第 c 个内容槽用**唯一**频率 base + c*step，
# 解码出频率即解码出绝对位置，重播会表现为位置回退。
SLOT_SECONDS = 0.5
FREQ_BASE = 600.0
FREQ_STEP = 150.0
TRACK_A_FREQ = 440.0
TRACK_SECONDS = 14.0
AMPLITUDE = 0.25


def slot_freq(content_slot):
    """内容槽 -> 唯一频率"""
    return FREQ_BASE + FREQ_STEP * content_slot


def slot_count(seconds=TRACK_SECONDS):
    return int(seconds / SLOT_SECONDS)


def all_slot_freqs(seconds=TRACK_SECONDS):
    return [slot_freq(c) for c in range(slot_count(seconds))]

# 分析参数
RMS_WIN_MS = 20
RMS_HOP_MS = 10
DETECT_FRAME_MS = 40


# --------------------------------------------------------------------- #
# 基础工具
# --------------------------------------------------------------------- #
def write_wav(path, samples, rate=RATE):
    """samples: list[float] in [-1, 1] -> 16bit mono PCM WAV"""
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    data = array.array("h")
    for s in samples:
        v = int(round(max(-1.0, min(1.0, s)) * 32767))
        data.append(v)
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(data.tobytes())
    return path


def read_wav_mono(path):
    """读 WAV -> (mono float list, rate)。立体声取左右均值。"""
    with wave.open(path, "rb") as w:
        channels = w.getnchannels()
        width = w.getsampwidth()
        rate = w.getframerate()
        raw = w.readframes(w.getnframes())
    if width != 2:
        raise SystemExit("只支持 16bit WAV，实际 %d bit" % (width * 8))
    data = array.array("h")
    data.frombytes(raw)
    if channels == 2:
        mono = array.array("f")
        for i in range(0, len(data) - 1, 2):
            mono.append((data[i] + data[i + 1]) / 32768.0 / 2.0)
    else:
        mono = array.array("f", [v / 32768.0 for v in data])
    return mono, rate


def goertzel_amp(samples, start, length, freq, rate):
    """单频幅度估计（矩形窗）。返回 [-1,1] 幅度。"""
    if length <= 0:
        return 0.0
    k = int(0.5 + length * freq / rate)
    if k <= 0 or k >= length:
        return 0.0
    w = 2.0 * math.pi * k / length
    coeff = 2.0 * math.cos(w)
    s1 = 0.0
    s2 = 0.0
    end = min(start + length, len(samples))
    for i in range(start, end):
        s0 = samples[i] + coeff * s1 - s2
        s2 = s1
        s1 = s0
    real = s1 - s2 * math.cos(w)
    imag = s2 * math.sin(w)
    return math.sqrt(real * real + imag * imag) * 2.0 / length


def env_window(n, rate, fade_ms=5):
    """5ms 淡入淡出窗，避免素材自带咔哒声。"""
    fade = min(int(fade_ms / 1000.0 * rate), n // 2)
    out = [1.0] * n
    for i in range(fade):
        g = i / fade
        out[i] = g
        out[n - 1 - i] = g
    return out


def rms_envelope(samples, rate, win_ms=RMS_WIN_MS, hop_ms=RMS_HOP_MS):
    """总电平包络：[(time, rms)]，hop 固定、窗口定长。"""
    win = int(rate * win_ms / 1000)
    hop = int(rate * hop_ms / 1000)
    out = []
    start = 0
    while start + win <= len(samples):
        seg = samples[start:start + win]
        acc = 0.0
        for v in seg:
            acc += v * v
        out.append((start / rate, math.sqrt(acc / len(seg))))
        start += hop
    return out


def median_filter(values, k=5):
    """中值滤波：吃掉指纹槽位带来的周期性涟漪，保留真正的突变。"""
    if not values:
        return []
    h = k // 2
    out = []
    for i in range(len(values)):
        lo = max(0, i - h)
        hi = min(len(values), i + h + 1)
        window = sorted(values[lo:hi])
        out.append(window[len(window) // 2])
    return out


def sliding_linear_residual(values, half=5):
    """滑动线性回归残差：衡量「突变」而非「趋势」。

    对每个点用左右各 half 个点做最小二乘直线拟合，
    残差 = 实际值 - 拟合值。平滑过渡的残差很小；
    台阶（突变）在跳变点附近产生一个尖峰。
    返回与 values 等长的残差列表（边缘处用单边拟合）。
    """
    n = len(values)
    if n == 0:
        return []
    res = []
    for i in range(n):
        lo = max(0, i - half)
        hi = min(n - 1, i + half)
        m = hi - lo + 1
        if m < 3:
            res.append(0.0)
            continue
        sx = 0.0
        sy = 0.0
        sxx = 0.0
        sxy = 0.0
        for j in range(lo, hi + 1):
            x = j - lo
            y = values[j]
            sx += x
            sy += y
            sxx += x * x
            sxy += x * y
        denom = m * sxx - sx * sx
        if abs(denom) < 1e-12:
            res.append(values[i] - sy / m)
            continue
        slope = (m * sxy - sx * sy) / denom
        intercept = (sy - slope * sx) / m
        res.append(values[i] - (intercept + slope * (i - lo)))
    return res


# --------------------------------------------------------------------- #
# gen：生成可辨别的一对素材
# --------------------------------------------------------------------- #
def build_track_a(seconds=TRACK_SECONDS):
    n = int(seconds * RATE)
    win = env_window(n, RATE)
    return [
        math.sin(2 * math.pi * TRACK_A_FREQ * i / RATE) * AMPLITUDE * win[i]
        for i in range(n)
    ]


def build_track_b(seconds=TRACK_SECONDS):
    """连续正弦指纹：第 c 槽用唯一频率 slot_freq(c)。

    关键：**相位连续**。
    早期版本在槽边界直接换频率（相位从 0 重新开始），
    波形出现幅度跳变（约 0.23），会被判成「爆音」——
    那是素材自带的缺陷，不是被测对象的问题。
    这里用相位累加器保证波形处处连续，只在边界做 5ms 频率滑音。
    """
    n = int(seconds * RATE)
    out = [0.0] * n
    slot_len = int(SLOT_SECONDS * RATE)
    glide = int(0.005 * RATE)
    n_slots = slot_count(seconds)
    phase = 0.0
    for s in range(n_slots):
        f0 = slot_freq(s)
        f1 = slot_freq(s + 1) if s + 1 < n_slots else f0
        start = s * slot_len
        end = min(start + slot_len, n)
        for i in range(start, end):
            local = i - start
            if local >= slot_len - glide and s + 1 < n_slots:
                g = (local - (slot_len - glide)) / glide
                f = f0 + (f1 - f0) * g
            else:
                f = f0
            phase += 2.0 * math.pi * f / RATE
            out[i] = math.sin(phase) * AMPLITUDE
    return out


def cmd_gen(args):
    outdir = os.path.abspath(args.out)
    os.makedirs(outdir, exist_ok=True)
    path_a = write_wav(os.path.join(outdir, "track-a.wav"), build_track_a())
    path_b = write_wav(os.path.join(outdir, "track-b.wav"), build_track_b())
    print(json.dumps({
        "trackA": path_a,
        "trackB": path_b,
        "seconds": TRACK_SECONDS,
        "trackAFreq": TRACK_A_FREQ,
        "slotSeconds": SLOT_SECONDS,
        "slotFreqBase": FREQ_BASE,
        "slotFreqStep": FREQ_STEP,
        "slotFreqRange": [slot_freq(0), slot_freq(slot_count() - 1)],
        "note": "连续正弦指纹：任意时刻的频率可反推槽位 -> 可客观判定「是否从头重播」",
    }, ensure_ascii=False, indent=2))
    return 0


# --------------------------------------------------------------------- #
# render：理想交叉参考 + 缺陷注入
# --------------------------------------------------------------------- #
def cmd_render(args):
    audio_dir = os.path.abspath(args.audio_dir)
    a, rate_a = read_wav_mono(os.path.join(audio_dir, "track-a.wav"))
    b, rate_b = read_wav_mono(os.path.join(audio_dir, "track-b.wav"))
    if rate_a != rate_b:
        raise SystemExit("两首素材采样率不一致")
    fade = int(args.fade * rate_a)
    mode = args.inject

    # A 播最后 fade 秒（到结尾为止），B 从 0 开始
    a_tail = a[len(a) - fade:] if len(a) > fade else list(a)
    out = [0.0] * (fade + len(b))
    for i in range(fade):
        p = i / fade
        av = a_tail[i] if i < len(a_tail) else 0.0
        bv = b[i] if i < len(b) else 0.0
        if mode == "step":
            # 注入台阶：交叉中途把两路一起拉低 40%
            if 0.4 < p < 0.6:
                av *= 0.6
                bv *= 0.6
        elif mode == "dropout":
            # 注入断层：交叉中途两路同时静音 0.2s
            if 0.4 < p < 0.5:
                av = 0.0
                bv = 0.0
        out[i] = av * (1.0 - p) + bv * p

    # 默认（正确行为）：交叉结束后 B 从**交叉时长处**继续（不重播开头）
    out = out[:fade] + list(b[fade:])
    if mode == "replay":
        # 注入「从头重播」：交叉结束后 B 又从 0 开始（复现 A12 那类缺陷）
        out = list(out[:fade]) + list(b)
    elif mode == "click":
        # 注入爆音：交叉中途加一个尖锐脉冲
        idx = fade // 2
        for k in range(-3, 4):
            if 0 <= idx + k < len(out):
                out[idx + k] += 0.9 if k == 0 else -0.3

    path = write_wav(os.path.abspath(args.out), out, rate_a)
    print(json.dumps({
        "reference": path,
        "fadeSeconds": args.fade,
        "injected": mode if mode != "none" else None,
    }, ensure_ascii=False))
    return 0


# --------------------------------------------------------------------- #
# analyze：录音分析
# --------------------------------------------------------------------- #
def internal_silence_gap(env):
    """返回有声区**内部**最长静音间隙（毫秒）与起点。

    只在有声区间 [首个有声帧, 最后有声帧] 内找间隙 ——
    录音开头「还没开始播」的那段静音不算，那是正常的前置留白。
    """
    peak = max((v for _, v in env), default=0.0)
    thr = peak * 0.01
    voiced = [t for t, v in env if v >= thr]
    if not voiced:
        return 0.0, None, thr
    v_lo, v_hi = voiced[0], voiced[-1]
    gap_ms = 0.0
    gap_at = None
    cur = None
    for t, v in env:
        if t < v_lo or t > v_hi:
            continue
        if v < thr:
            if cur is None:
                cur = t
        else:
            if cur is not None:
                if (t - cur) * 1000 > gap_ms:
                    gap_ms = (t - cur) * 1000
                    gap_at = cur
                cur = None
    if cur is not None and (v_hi - cur) * 1000 > gap_ms:
        gap_ms = (v_hi - cur) * 1000
        gap_at = cur
    return gap_ms, gap_at, thr


def analyze_capture(wav_path, fade_seconds=3.0):
    mono, rate = read_wav_mono(wav_path)
    result = {"wav": wav_path, "durationSeconds": round(len(mono) / rate, 3)}

    env = rms_envelope(mono, rate)
    if not env:
        result["error"] = "录音为空"
        return result
    peak = max(v for _, v in env)
    thr = max(peak * 0.03, 1e-4)
    voiced = [t for t, v in env if v > thr]
    if not voiced:
        result["error"] = "录音中没有检测到任何声音"
        return result
    t_voice_start, t_voice_end = voiced[0], voiced[-1]
    result["voicedSpan"] = [round(t_voice_start, 3), round(t_voice_end, 3)]

    # --- A 带（440 Hz）包络：定位交叉窗口 ---
    frame = int(DETECT_FRAME_MS / 1000.0 * rate)
    hop = int(0.01 * rate)
    a_times = []
    a_amps = []
    pos = int(t_voice_start * rate)
    end = int(t_voice_end * rate)
    while pos + frame <= end:
        a_times.append(pos / rate)
        a_amps.append(goertzel_amp(mono, pos, frame, TRACK_A_FREQ, rate))
        pos += hop
    if not a_amps:
        result["error"] = "无法计算 A 带包络"
        return result

    a_base = max(a_amps)
    result["aBaseAmplitude"] = round(a_base, 4)

    # 交叉起点：A 的**最后一次**淡出开始；终点：A 几乎消失
    #
    # 为什么不能取「第一次下降」：
    # 录音开头有一段「静音 -> 满音量」的起播爬升，第一个跌破 97% 的点在那里，
    # 会把整个起播瞬态误当成交叉窗口（早期版本就是这么错的：
    # fadeStart=9.99 实际交叉在 16.25）。
    # 正确口径：交叉是 A 的**末次**单调淡出，
    # 所以起点 = 「最后一次 A >= 基线 95% 的时刻」。
    fade_start = None
    for t, av in zip(a_times, a_amps):
        if av >= a_base * 0.95:
            fade_start = t
    fade_end = None
    if fade_start is not None:
        for t, av in zip(a_times, a_amps):
            if t <= fade_start:
                continue
            if av < a_base * 0.04:
                fade_end = t
                break
    result["fadeStart"] = round(fade_start, 3) if fade_start is not None else None
    result["fadeEnd"] = round(fade_end, 3) if fade_end is not None else None
    result["fadeMeasuredSeconds"] = (
        round(fade_end - fade_start, 3)
        if (fade_start is not None and fade_end is not None) else None
    )
    result["expectedFadeSeconds"] = fade_seconds
    if fade_start is None or fade_end is None:
        # 没有交叉窗口（关闭态普通切歌 / 或交叉压根没发生）。
        #
        # 两条口径并用，互相校验：
        #  ① 宽带 RMS 内部静音（internal_silence_gap）—— 受录音底噪影响，
        #     底噪高于峰值的 1% 时会把真实空档「填平」，只能作为辅助。
        #  ② 窄带指纹边界（a_end → b_onset）—— 底噪是宽带的，单频 Goertzel
        #     幅度很低，因此对底噪免疫，用它算切歌空档更可信。
        gap_ms, gap_at, _thr = internal_silence_gap(env)
        result["internalSilenceMs"] = round(gap_ms, 1)
        result["internalSilenceAt"] = gap_at

        a_end = None
        for t, av in zip(a_times, a_amps):
            if av >= a_base * 0.10:
                a_end = t
        b_onset = None
        b_first_freq = None
        if a_end is not None:
            b_freqs = all_slot_freqs()
            probe_end = min(t_voice_end, a_end + 3.0)
            t = max(0.0, a_end - 0.05)
            while t + DETECT_FRAME_MS / 1000.0 <= probe_end:
                p0 = int(t * rate)
                best_f, best_amp = None, 0.0
                for f in b_freqs:
                    amp = goertzel_amp(mono, p0, frame, f, rate)
                    if amp > best_amp:
                        best_amp, best_f = amp, f
                if best_amp >= a_base * 0.10:
                    b_onset = t + DETECT_FRAME_MS / 2000.0
                    b_first_freq = best_f
                    break
                t += 0.01
        fingerprint_gap_ms = (
            round((b_onset - a_end) * 1000, 1)
            if (a_end is not None and b_onset is not None) else None
        )
        result["aEnd"] = round(a_end, 3) if a_end is not None else None
        result["bOnset"] = round(b_onset, 3) if b_onset is not None else None
        result["fingerprintGapMs"] = fingerprint_gap_ms
        result["bFirstFreq"] = round(b_first_freq, 1) if b_first_freq else None
        result["bStartsFromZero"] = (
            bool(b_first_freq) and abs(b_first_freq - slot_freq(0)) <= FREQ_STEP / 2
        )

        # 无断层：优先用指纹口径；拿不到指纹边界时退回宽带口径。
        effective_gap = fingerprint_gap_ms if fingerprint_gap_ms is not None else gap_ms
        result["effectiveGapMs"] = effective_gap
        result["dropoutVerdict"] = effective_gap <= 60.0
        result["ok"] = fingerprint_gap_ms is not None
        if fingerprint_gap_ms is None:
            result["error"] = "未能定位切歌边界（A 带消失后 3 秒内没检测到 B 指纹）"
        result["verdicts"] = {
            "noVolumeStep": None,
            "noClick": None,
            "noDropout": result["dropoutVerdict"],
            "noReplayFromStart": result["bStartsFromZero"] if result["ok"] else None,
        }
        result["allPass"] = all(v is True for v in result["verdicts"].values())
        return result

    # --- B 的起播点：指纹首次可靠出现 ---
    # 用于计算「交叉结束时 B 应该播到哪个内容位置」
    b_onset = None

    # --- 槽位解码（指纹频率 → 绝对位置）---
    #
    # 每个内容槽有唯一频率，所以「解出的频率」直接就是「内容位置」。
    # 采样点按时间均匀铺开（每 SLOT_SECONDS 一个），
    # 解出的 content_pos 若随时间**回退**，即说明内容被重播。
    slot_len = SLOT_SECONDS
    n_slots = int((t_voice_end - fade_start) / slot_len) + 1
    all_freqs = all_slot_freqs()
    slots = []
    for s in range(max(0, n_slots)):
        st = fade_start + s * slot_len
        p0 = int(st * rate)
        length = int(0.30 * rate)
        amps = []
        for f in all_freqs:
            amps.append(goertzel_amp(mono, p0, length, f, rate))
        best = max(range(len(amps)), key=lambda i: amps[i])
        tot = sum(amps) or 1e-9
        slots.append({
            "sampleIndex": s,
            "time": round(st, 3),
            "freq": all_freqs[best],
            "contentPos": best,
            "amp": round(amps[best], 4),
            "confidence": round(amps[best] / tot, 3),
        })
    result["slots"] = slots

    reliable = [
        s for s in slots
        if s["amp"] > a_base * 0.12 and s["confidence"] > 0.5
    ]
    result["reliableSlotCount"] = len(reliable)

    # B 起播点：第一个可靠解码的槽位（此时 contentPos 应该是 0 或 1）
    if reliable:
        b_onset = reliable[0]["time"]
    result["bOnset"] = b_onset

    # 位置回退检测：contentPos 应随时间单调不减
    regress = []
    prev = None
    for s in reliable:
        if prev is not None and s["contentPos"] <= prev:
            regress.append({
                "from": prev,
                "to": s["contentPos"],
                "time": s["time"],
            })
        prev = s["contentPos"]
    result["positionRegressions"] = regress

    # --- 台阶：淡出窗口内 A 带包络的「跳变帧数」 ---
    #
    # 口径演进（每一次都是被实测数据纠正的）：
    #  ① 「两路之和恒定」——错。线性幅度交叉对不相关信号有固有的 -3 dB 中点凹陷，
    #     那是交叉本身的特点，不是缺陷。
    #  ② 「滑动线性回归残差」——错。指纹槽位每 0.5s 换频率，录音带 ~40ms 周期
    #     电平涟漪，回归残差把它当突变（连理想参考都误报）。
    #  ③ 「整体 RMS 包络中值滤波后的最大跳变」——仍不对：交接处的静音间隙
    #     （缺陷 2）会让电平掉到 0 再跳回来，这个「静音后恢复」落在
    #     [fade_start-0.3, fade_end+0.3] 里被算成台阶。实测修复前后都因此报
    #     43–44%，与包络本身无关 —— 判据被另一个缺陷污染了。
    #  ④ 现在直接测 **A 带（440Hz）包络在淡出窗口内的相邻帧差**：
    #     A 带幅度 ∝ 主元素音量，线性淡出时每 10ms 应均匀下降约 0.0033；
    #     若只在 ontimeupdate（265ms）推进，就表现为「长时间持平 + 一次跳 0.088」。
    #     统计归一化后 d > 0.02 的跳变帧数：
    #       理想参考 0 / 注入台阶 8 / 修复前真实录音 31 / 修复后期望 0
    #     阈值取 3。窗口严格限于 [fade_start, fade_end]，不含交接静音。
    fade_seg = [
        (t, av / a_base)
        for t, av in zip(a_times, a_amps)
        if fade_start <= t <= fade_end
    ]
    fade_vals = [v for _, v in fade_seg]
    diffs = [
        abs(fade_vals[i] - fade_vals[i - 1])
        for i in range(1, len(fade_vals))
    ]
    jump_frames = sum(1 for d in diffs if d > 0.02)
    sorted_diffs = sorted(diffs)
    median_diff = sorted_diffs[len(sorted_diffs) // 2] if sorted_diffs else 0.0
    result["envelopeJumpFrames"] = jump_frames
    result["envelopeFrameCount"] = len(fade_vals)
    result["envelopeMaxDiff"] = round(max(diffs), 4) if diffs else 0.0
    result["envelopeMedianDiff"] = round(median_diff, 4)
    result["stepVerdict"] = jump_frames <= 3

    # 保留旧指标作为诊断信息（不再参与判定），便于回放时对照
    seg = [
        (t, v) for t, v in env
        if fade_start - 0.3 <= t <= fade_end + 0.3
    ]
    vals = [v for _, v in seg]
    times = [t for t, _ in seg]
    filtered = median_filter(vals, 5)
    peak_jump = 0.0
    peak_at = None
    for i in range(1, len(filtered)):
        d = abs(filtered[i] - filtered[i - 1])
        if d > peak_jump:
            peak_jump = d
            peak_at = times[i]
    lvl = max(vals) if vals else 0.0
    result["stepPeakJump"] = round(peak_jump, 5)
    result["stepPeakJumpRatio"] = round(peak_jump / lvl, 4) if lvl > 0 else 0.0
    result["stepPeakAt"] = peak_at
    result["stepLevel"] = round(lvl, 5)

    # --- 爆音：样本级跳变 vs 正弦理论上限 ---
    #
    # 两路叠加时理论最大差分 = A 的最大差分 + B 的最大差分。
    # B 的频率随槽位升高（最高 = slot_freq(最大槽)），
    # 用实际参与的最高频率算上限，避免误报。
    max_f = max(all_freqs) if all_freqs else FREQ_BASE
    i0 = int(fade_start * rate)
    i1 = min(len(mono), int(fade_end * rate))
    max_jump = 0.0
    jump_at = 0.0
    for i in range(i0 + 1, i1):
        d = abs(mono[i] - mono[i - 1])
        if d > max_jump:
            max_jump = d
            jump_at = i / rate
    theo = AMPLITUDE * 2 * (
        math.sin(math.pi * TRACK_A_FREQ / rate) + math.sin(math.pi * max_f / rate)
    )
    result["maxSampleJump"] = round(max_jump, 5)
    result["maxJumpAt"] = round(jump_at, 3)
    result["theoreticalSineJump"] = round(theo, 5)
    result["clickVerdict"] = max_jump <= theo * 1.6

    # --- 断层：内部静音间隙 ---
    #
    # 口径演进：
    #  ① 「交叉窗口内最低 RMS / 最高 RMS」——不够。
    #     线性幅度交叉固有 -3 dB 凹陷（比值约 0.707），阈值很难卡准。
    #  ② 现在直接测「**有声区内部**的静音间隙」：
    #     有声区内若出现一段接近数字静音，就是真实的断层。
    #     关键是要排除「录音开头还没开始播」的那段静音 ——
    #     所以只在有声区 [首, 尾] 内部找间隙。
    # 实测标定：理想无缺陷 0ms / 注入重播 0ms / 注入爆音 0ms / 对照连续音 0ms
    #           注入断层 250ms / 真实录音 150ms
    # 阈值 60ms（约 1/50 秒，正常听感上已可察觉为「断了一下」）。
    gap_ms, gap_at, _gap_thr = internal_silence_gap(env)
    result["internalSilenceMs"] = round(gap_ms, 1)
    result["internalSilenceAt"] = gap_at
    result["dropoutVerdict"] = gap_ms <= 60.0

    # --- 重复起播：接续后内容位置应继续前进 ---
    #
    # 交叉期间第二元素从 track-b 的 0 秒播到 fade_seconds，
    # 所以接续处的**内容位置**应约等于 fade_seconds / SLOT_SECONDS。
    # 若接续后位置回退到 0 附近 → 下一首从头重播（A12 那类缺陷）。
    # 期望位置 = 「B 从起播到交叉结束播了多久」换算成槽数。
    # 用实测的 B 起播点，而不是名义 fade_seconds：
    # 交叉实际时长受预取完成时刻影响（可能略短于名义 3 秒）。
    if b_onset is not None:
        expected_pos = int(max(0.0, fade_end - b_onset) / slot_len)
    else:
        expected_pos = int(fade_seconds / slot_len)
    post = [s for s in reliable if s["time"] > fade_end - 0.15]
    result["expectedContentPos"] = expected_pos
    result["firstContentPosAfterFade"] = post[0]["contentPos"] if post else None
    result["positionAfterFade"] = [
        {"contentPos": s["contentPos"], "freq": s["freq"], "time": s["time"]}
        for s in post[:6]
    ]
    result["replayVerdict"] = bool(post) and post[0]["contentPos"] >= expected_pos - 1

    result["verdicts"] = {
        "noVolumeStep": result.get("stepVerdict"),
        "noClick": result.get("clickVerdict"),
        "noDropout": result.get("dropoutVerdict"),
        "noReplayFromStart": result.get("replayVerdict"),
    }
    result["allPass"] = all(v is True for v in result["verdicts"].values())
    return result


def cmd_analyze(args):
    res = analyze_capture(os.path.abspath(args.wav), args.fade)
    text = json.dumps(res, ensure_ascii=False, indent=2)
    if args.out:
        os.makedirs(os.path.dirname(os.path.abspath(args.out)) or ".", exist_ok=True)
        with open(args.out, "w", encoding="utf-8") as f:
            f.write(text)
    print(text)
    return 0 if res.get("allPass") else 1


def main():
    ap = argparse.ArgumentParser(description="音频实验室")
    sub = ap.add_subparsers(dest="cmd", required=True)

    g = sub.add_parser("gen", help="生成可辨别的一对测试音源")
    g.add_argument("--out", required=True)
    g.set_defaults(func=cmd_gen)

    an = sub.add_parser("analyze", help="分析立体声混音录音")
    an.add_argument("--wav", required=True)
    an.add_argument("--out")
    an.add_argument("--fade", type=float, default=3.0)
    an.set_defaults(func=cmd_analyze)

    r = sub.add_parser("render", help="渲染理想交叉参考 / 注入缺陷做反向对照")
    r.add_argument("--audio-dir", required=True)
    r.add_argument("--out", required=True)
    r.add_argument("--fade", type=float, default=3.0)
    r.add_argument("--inject", default="none",
                   choices=["none", "step", "dropout", "replay", "click"])
    r.set_defaults(func=cmd_render)

    args = ap.parse_args()
    sys.exit(args.func(args))


if __name__ == "__main__":
    main()
