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
# 窄带指纹判据：噪声地板 × 该倍数 = 判定「有信号」的阈值。
# 底噪是宽带的，单频幅度只有宽带 RMS 的约 1/80，取 8 倍既能越过底噪
# 又不会被素材自身的频率涟漪误触发（实测理想参考与注入缺陷均可正确区分）。
FINGERPRINT_FLOOR_MULTIPLE = 8.0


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
    """读 WAV -> (mono float list, rate)。立体声取左右均值。

    注意：ffmpeg 写出的 WAV 头**不回填真实长度**（帧数字段固定为
    0x3FFFFFFF = 1073741823），直接用 `w.getnframes()` 会得到
    「22369 秒」这种荒谬时长。必须按**实际文件大小**回算真实帧数，
    否则 durationSeconds 等派生字段全错。

    判定「头不可信」的条件：声明帧数 × 每帧字节数 > 文件实际剩余字节数。
    """
    file_size = os.path.getsize(path)
    with wave.open(path, "rb") as w:
        channels = w.getnchannels()
        width = w.getsampwidth()
        rate = w.getframerate()
        declared = w.getnframes()
        # data chunk 负载的实际起点（绝对偏移）→ 可用字节数 = 文件大小 - 起点
        data_start = w._data_chunk.offset
        data_bytes = max(0, file_size - data_start)
        frames = data_bytes // (channels * width)
        if declared > frames:
            # 头声明的长度超过实际数据 —— 以实际为准
            declared = frames
        raw = w.readframes(declared)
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


def fingerprint_dropout_gap(mono, rate, freqs, t_from, t_to,
                            scan_step=0.1, frame_ms=20,
                            extra_freqs=None, band_ratio=0.4):
    """窄带指纹口径的「断层」检测：返回 (gap_ms, gap_at, 阈值, 地板)。

    动机：宽带 RMS 判据在有环境噪声的录音里会失效 —— 底噪会把真实静音
    间隙「填平」（漏报），也会把起播噪声起伏当成间隙（误报）。素材指纹
    是单频的、环境噪声是宽带的，单频 Goertzel 幅度天然对噪声免疫。

    口径演进（B41，2026-12-10 重构）：
    旧版只扫 B 曲 slot 频率（600–4650Hz），且用宽带 voicedSpan 当扫描区间：
      · 交叉前 A-only 段（440Hz）在所有 slot 频点上都是低电平 → 误报
        「4.4s 断层 @10.8s」（该时刻其实正在播 A 曲，且早于 fadeStart）；
      · 干净参考里 floor 恰等于信号幅度，阈值 floor*2 反而使所有点都低于
        阈值 → 注入的 280ms 断层漏报。
    现在：
      1. 每点取 max(A 曲频率, 所有 slot 频率) 的 Goertzel 幅度 —— A-only、
         B-only、交叉段都有信号，任一存在于即有声音。
      2. 先用「峰值 × band_ratio（默认 0.4）」定界**有效信号区**：只有达到
        稳定基线的段才纳入断层判定，排除真实录音里 0–9s 的起播前噪声
        爬升（那段 A/B 指纹只有 0.01–0.15，是噪声不是音乐）。
      3. 区内阈值用滑动中位（窗口 11 点 = 1.1s）× 0.35，**不设全局 floor
        下限**（干净参考 floor=信号幅度，加下限会把信号全判成低电平）。
      4. 低于阈值且前后都有高电平的连续段 = 断层。
    四组样本标定（见 PITFALLS B41）：理想 0 / 注入断层 400ms@1.2s /
    注入爆音 0 / 噪声真实录音 0。粒度 0.1s 远细于槽长 0.5s。
    """
    frame = int(frame_ms / 1000.0 * rate)
    all_freqs = list(freqs) + list(extra_freqs or [])
    rows = []
    t = t_from
    while t + frame_ms / 1000.0 <= t_to:
        p0 = int(t * rate)
        best = 0.0
        for f in all_freqs:
            amp = goertzel_amp(mono, p0, frame, f, rate)
            if amp > best:
                best = amp
        rows.append((t, best))
        t += scan_step
    if len(rows) < 5:
        return 0.0, None, 0.0, 0.0

    amps = [a for _, a in rows]
    peak = max(amps)
    floor = sorted(amps)[len(amps) // 4]   # 25 分位，仅作诊断输出

    # 1) 峰值比例定界有效信号区：取所有 >= peak*band_ratio 的点的首尾，
    #    排除起播前噪声爬升与结尾淡出（它们不是音乐播放区）。
    gate = peak * band_ratio
    stable = [i for i, a in enumerate(amps) if a >= gate]
    if len(stable) < 3:
        return 0.0, None, gate, floor
    rows = rows[stable[0]:stable[-1] + 1]
    amps = [a for _, a in rows]

    # 2) 区内滑动中位阈值（无全局 floor 下限，见口径演进说明）。
    win = 11
    thr_at = []
    for i in range(len(rows)):
        lo = max(0, i - win // 2)
        hi_i = min(len(rows), i + win // 2 + 1)
        local = sorted(amps[lo:hi_i])
        thr_at.append(local[len(local) // 2] * 0.35)
    thr = max(thr_at) if thr_at else 0.0

    # 3) 被高电平包围的低电平连续段 = 断层（首尾段不算，排除淡入淡出）。
    hi = [a >= thr_at[i] for i, (_, a) in enumerate(rows)]
    best_gap, best_at = 0.0, None
    i = 0
    n = len(rows)
    while i < n:
        if hi[i]:
            i += 1
            continue
        j = i
        while j < n and not hi[j]:
            j += 1
        if i > 0 and j < n:
            gap = (rows[j][0] - rows[i - 1][0]) * 1000
            if gap > best_gap:
                best_gap, best_at = gap, rows[i][0]
        i = j
    return round(best_gap, 1), best_at, thr, floor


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
    # A 带测量可信度诊断（B42）：A 曲素材幅度就是 AMPLITUDE(0.25)，经系统混音
    # 后录音里的 A440 基线通常只有 0.01–0.05。若 a_base 反而超过素材幅度，
    # 说明 A440 测量被 B 曲能量串扰（录音链路问题，非素材），此时 A 带包络
    # 剧烈震荡、fadeStart 定位漂移，台阶跳变帧数不可信 —— 必须如实标记，
    # 不能拿一个被污染的跳变帧数当产品缺陷结论，也不能为此改台阶判据。
    result["aBandSuspicious"] = a_base > AMPLITUDE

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
    # 交叉窗口必须**有合理长度**：A 带在切歌时也会瞬间消失（关闭态的
    # 换源空档），只凭「A 带消失」判定交叉会把关闭态误判成交叉态
    # （实测误判出 fadeStart=17.78 / fadeEnd=17.83，仅 0.05 秒）。
    # 真正的交叉淡化窗口 ≥ 1 秒，故用 1 秒作下限。
    fade_len = (
        fade_end - fade_start
        if (fade_start is not None and fade_end is not None) else 0.0
    )
    if fade_start is not None and fade_end is not None and fade_len < 1.0:
        result["fadeTooShort"] = True
        fade_start = None
        fade_end = None
    if fade_start is None or fade_end is None:
        # 没有交叉窗口（关闭态普通切歌 / 或交叉压根没发生）。
        #
        # 口径：纯**槽位解码**（不再依赖「A 带消失」这一强假设）。
        #
        # 为什么不用 A 带：A 带是 440Hz 恒定音，在有环境噪声的录音里
        # 无法可靠判定「A 何时消失」（实测底噪环境下 aEnd 会落在录音末尾）。
        # 而 B 侧素材每个 0.5 秒槽有唯一指纹频率，直接解出「每个槽解出的
        # 频率 → 槽号」，就能得到 B 的起播位置与首槽号，天然对底噪免疫
        # （底噪是宽带的，单频幅度只有宽带 RMS 的约 1/80）。
        gap_ms, gap_at, _thr = internal_silence_gap(env)
        result["internalSilenceMs"] = round(gap_ms, 1)
        result["internalSilenceAt"] = gap_at

        b_freqs = all_slot_freqs()
        # ---- 逐槽解码：取「最强指纹频率」及其幅度 ----
        slot_len = SLOT_SECONDS
        slots = []
        t = 0.0
        while t + DETECT_FRAME_MS / 1000.0 <= t_voice_end:
            p0 = int(t * rate)
            best_f, best_amp = None, 0.0
            for f in b_freqs:
                amp = goertzel_amp(mono, p0, frame, f, rate)
                if amp > best_amp:
                    best_amp, best_f = amp, f
            slots.append({
                "time": round(t, 3),
                "freq": best_f,
                "amp": best_amp,
                "slot": (int(round((best_f - FREQ_BASE) / FREQ_STEP))
                         if best_f is not None else None),
            })
            t += slot_len
        if not slots:
            result["error"] = "录音太短，无法建立槽位解码"
            return result

        # ---- 噪声地板与阈值 ----
        #
        # 用**滑动中位**（窗口 9 槽）而非全局中位：录音前后段可能是
        # 纯噪声、也可能全是信号，全局中位会随内容分布漂移。
        # 滑动中位跟随局部环境，阈值更稳。
        # 上限取「全局峰值的 20%」：信号段自身的幅度会抬高局部地板，
        # 不设上限会把真正的信号段一起判掉（实测 slot=0 起手槽被误杀）。
        win = 9
        floor_at = []
        for i in range(len(slots)):
            lo = max(0, i - win // 2)
            hi = min(len(slots), i + win // 2 + 1)
            local = sorted(s["amp"] for s in slots[lo:hi])
            floor_at.append(local[len(local) // 2])
        peak_amp = max(s["amp"] for s in slots)
        thr = max(
            min(f * FINGERPRINT_FLOOR_MULTIPLE, peak_amp * 0.20)
            for f in floor_at
        )
        thr = max(thr, peak_amp * 0.05)
        result["noiseFloor"] = round(
            sorted(s["amp"] for s in slots)[len(slots) // 2], 6
        )
        result["fingerprintPeak"] = round(peak_amp, 6)
        result["fingerprintThreshold"] = round(thr, 6)

        # ---- 强槽：连续性判据 ----
        # 单个强槽可能是噪声偶然命中；要求**连续 3 个槽以上**构成
        # 「频率单调 + 步进为 1」的递增序列，才认定为真实指纹段。
        #
        # 关键：A 素材是 440Hz 恒定音，在指纹频点上几乎无响应，
        # 所以「A 播放期间」的解码是随机的、不会形成连续递增序列；
        # 只有 B（槽位指纹）的播放段才会形成。这正是能在有环境噪声的
        # 录音里定位切歌边界的原因。
        # ---- 指纹段识别：纯靠「槽号连续递增」，不依赖幅度阈值 ----
        #
        # 这是能在有环境噪声的录音里工作的关键：
        # ① A 素材是 440Hz 恒定音，在指纹频点上无响应 → 解出的槽号是随机的，
        #    绝不会形成「逐槽 +1」的序列；
        # ② B 素材每个槽用唯一频率（600 + 150×槽号）→ 解出的槽号必然逐槽 +1；
        # ③ 环境噪声是宽带的，只能偶然命中某个频点 → 槽号随机，不成序列。
        # 因此「连续 3 槽以上、槽号步进为 1」就是 B 播放段的强特征，
        # 不需要任何幅度阈值 —— 也就不受环境噪声强度影响。
        runs = []
        cur = []
        for s in slots:
            if s["slot"] is None:
                if len(cur) >= 3:
                    runs.append(cur)
                cur = []
                continue
            if not cur:
                cur = [s]
                continue
            prev = cur[-1]
            step = s["slot"] - prev["slot"]
            # 步进必须**恰好为 1**（严格递增）：
            # 噪声段解出的槽号是随机的，常出现「0,0,0」（600Hz 是最低指纹
            # 频率，噪声落在它上面时会解出 slot=0），步进为 0 会被这里排除，
            # 避免噪声段被误认成指纹段、把真正的 B 段首槽（slot=0）挤掉。
            if step == 1 and (s["time"] - prev["time"]) <= slot_len * 1.6:
                cur.append(s)
            else:
                if len(cur) >= 3:
                    runs.append(cur)
                cur = [s]
        if len(cur) >= 3:
            runs.append(cur)

        b_onset = None
        b_first_slot = None
        best_run = None
        if runs:
            # 取**最长**的递增指纹段（B 播放期间槽号连续递增）
            best_run = max(runs, key=len)
            b_first_slot = best_run[0]["slot"]
            # 起播点做**细粒度回扫**：槽粒度（0.5s）只能定位到 ±250ms，
            # 而空档本身只有几十毫秒，必须回到 0.01s 精度。
            # 判据：首个指纹频率在细扫中首次超过「噪声地板 × 倍数」。
            first_freq = slot_freq(b_first_slot) if b_first_slot is not None else None
            b_onset = best_run[0]["time"]
            if first_freq is not None:
                L = int(0.02 * rate)
                step = 0.01
                t = max(0.0, best_run[0]["time"] - slot_len)
                prev_amp = 0.0
                while t <= best_run[0]["time"] + slot_len:
                    amp = goertzel_amp(mono, int(t * rate), L, first_freq, rate)
                    if prev_amp < thr * 0.5 and amp >= thr:
                        b_onset = t
                        break
                    prev_amp = amp
                    t += step
        result["bOnset"] = round(b_onset, 3) if b_onset is not None else None
        result["bFirstSlot"] = b_first_slot
        result["bFirstFreq"] = (
            round(slot_freq(b_first_slot), 1) if b_first_slot is not None else None
        )
        result["bStartsFromZero"] = b_first_slot == 0
        result["fingerprintRunLength"] = (
            max(len(r) for r in runs) if runs else 0
        )

        # ---- 空档：B 段起播前、上一个指纹段结束后的空白 ----
        # 关闭态场景里 A 无槽位指纹，因此每段指纹都属 B；
        # 两段之间的间隔即「切歌空档」。若只有一段（录音只含一次切歌），
        # 则退化为「A 带结束 → B 开始」，用 A 带能量判据（噪声环境下不可靠，
        # 此时如实标记为不可测）。
        fingerprint_gap_ms = None
        gap_basis = None
        if best_run is not None:
            prior = [r for r in runs if r[-1]["time"] < best_run[0]["time"]]
            if prior:
                prev_run = max(prior, key=lambda r: r[-1]["time"])
                gap = (best_run[0]["time"] - prev_run[-1]["time"]) * 1000
                fingerprint_gap_ms = round(gap, 1)
                gap_basis = "fingerprint-segments"
            else:
                # 单段：B 起播点已知，A 结束点用 A 带能量（440Hz）估计。
                # 必须**细粒度**（0.01s）回扫：粗采样（0.5s 槽）会把 A 的
                # 结束点与 B 的起播点混在一起，误差可达 ±250ms；
                # 实测细扫能定位到 A 在 17.82 掉零、B 在 17.90 起跳。
                a_end_guess = None
                if b_onset is not None:
                    lo = max(0.0, b_onset - 2.0)
                    step = 0.01
                    L = int(0.02 * rate)
                    t = lo
                    while t < b_onset:
                        amp = goertzel_amp(mono, int(t * rate), L, TRACK_A_FREQ, rate)
                        if amp >= a_base * 0.10:
                            a_end_guess = t + step
                        t += step
                if a_end_guess is not None and a_end_guess <= b_onset:
                    fingerprint_gap_ms = round((b_onset - a_end_guess) * 1000, 1)
                    gap_basis = "a-band-to-fingerprint"
        result["fingerprintGapMs"] = fingerprint_gap_ms
        result["fingerprintGapBasis"] = gap_basis
        result["fingerprintRunCount"] = len(runs)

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
    # 理论上限必须用**录音实测幅度** a_base，不能用素材生成幅度 AMPLITUDE：
    # 录音经系统立体声混音后幅度被放大（实测 a_base≈0.51 = 素材 0.25 的 2.06 倍），
    # 拿 AMPLITUDE 算出的 theo 偏小一半，会把起播/交叉处的正常跳变误判成爆音。
    # 判据本身是「相对正弦理论上限的倍数」，幅度基准必须与 max_jump 同为录音尺度。
    # （注入爆音对照仍能被检出：尖锐脉冲幅度远超该上限的 1.6 倍，见自检。）
    theo = a_base * 2 * (
        math.sin(math.pi * TRACK_A_FREQ / rate) + math.sin(math.pi * max_f / rate)
    )
    result["maxSampleJump"] = round(max_jump, 5)
    result["maxJumpAt"] = round(jump_at, 3)
    result["theoreticalSineJump"] = round(theo, 5)
    result["theoreticalSineBasis"] = round(a_base, 4)  # 诊断：判据采用的录音幅度基准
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

    # 窄带指纹口径的断层检测（对环境噪声免疫）。
    # 宽带口径在底噪 > 信号 1% 时会把真实静音填平 → 漏报（实测 280ms 断层被判 0ms）。
    fp_gap, fp_at, fp_thr, fp_floor = fingerprint_dropout_gap(
        mono, rate, all_slot_freqs(), t_voice_start, t_voice_end,
        extra_freqs=[TRACK_A_FREQ],  # A 曲 440Hz：交叉前 A-only 段也要算有信号（B41）
    )
    result["fingerprintSilenceMs"] = fp_gap
    result["fingerprintSilenceAt"] = fp_at
    result["fingerprintThreshold"] = round(fp_thr, 6)
    result["fingerprintFloor"] = round(fp_floor, 6)
    # 断层判定取两者中**更严格**的那个（更大的间隙）：
    # 宽带口径在干净录音里更准（阈值 0ms 说明无缺陷），
    # 窄带口径在噪声录音里才有效；两者取大可避免任一单独漏报。
    effective_gap = max(gap_ms, fp_gap)
    result["effectiveGapMs"] = round(effective_gap, 1)
    result["dropoutVerdict"] = effective_gap <= 60.0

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
