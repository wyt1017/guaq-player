# Debug Session: spectrum-static-render

**Status:** [OPEN]

## 症状 (Symptom)
频谱律动条（div.eq 的 28 根竖条）呈固定规律起伏，与播放的音乐无关。用户确认**正在播放且有声音**，但频谱条不走真实音频能量（仍是 idle 正弦呼吸）。

## 期望 (Expected)
播放中频谱高度应与当前音乐的可听频段能量联动（`readEnergy()` 返回真实能量，进入 `energy > 0.001` 分支），随鼓点/人声起伏。

## 复现步骤 (Reproduction)
1. `npm run dev:desktop` 启动应用。
2. 播放一首先歌。
3. 观察 `div.eq` 竖条+播放期间终端日志。
4. 现象：能听到声音，律动点 `eq-dot` 跳动，但主频谱条走固定正弦呼吸，不看左跟音乐。

## 已知日志事实（来自用户实装）
- `[dbg] audioCtx state=running`
- `[dbg] 频谱接入成功 analyser+destination 已连`
- `[dbg] play() 成功 state=running`
- `[dbg] playing 事件触发（真正出声）`
- **未出现** `[dbg] getByteFrequencyData 异常`（说明 getByteFrequencyData 不抛错）
- `readEnergy()≤0.001` → 频谱走 idle 分支（0.62+0.38*sin 正弦呼吸），与现象吻合

## 假设 (可证伪)

- H1 (source-not-connected): analyser 虽标记接入且不抛错，但 `createMediaElementSource` 建立的音频上游并未真正把当前播放的 audio 内容路由到 analyser，导致 `getByteFrequencyData` 填的全是 Uint8Array 初始的 0。关键证据点：`readEnergy` 采样 `freqData` 前 12 个 bin，打印其原始值 sum / len / rawBin 前若干。
- H2 (playing-flag-not-needed-mismatch): `readEnergy` 的 `if(!playing) return 0` 前提。但 `playing` 在 `play().then()` 置 true，Spectrum rAF 每帧轮询，应已 true。证据点：打印 `playing` 值 + Spectrum tick 里调用 `readEnergy()` 是否在播放时进 >0.001。
- H3 (bin-range-wrong): `fftSize=128` → frequencyBinCount=64，`readEnergy` 只取前 12 bin（0~344Hz@44.1k）求和平均再 /190。若该歌低频占比低，`sum/n/190` 可能 <0.001 → 应打印前 12 个 bin 的真实原始字节值来判断是「全 0」还是「有值但被 190 归一化削太低」。
- H4 (sampleRate/type-mismatch): `getByteFrequencyData` 因 Uint8Array 类型/采样率 mismatch 返回异常，但被外层 try/catch 吞掉后仍 return 0——本会话已加 console.warn，用户日志未见该 warn，故 H4 已被证据拒绝（前提：该 warn 确实在渲染进程输出）。

## 插桩方案
- 在 `readEnergy()` 内，用 `#region debug-point S1` 包裹节流上报（每 ~700ms）：playing/analyser存在/len/前4bin原始/sum/n/avg/energy。
- 在 `Spectrum.tick()` 内，用 `#region debug-point S2` 包裹节流上报（每 ~900ms）：energy 与进入 real/idle 分支。
- 由于系统无 Python（python/py 均不可用），Debug Server 无法启动；改走该项目既有的「主进程 console-message 转发」通道：渲染层 console.log('[DBG-SP] …') 会经主进程转发到 `npm run dev:desktop` 终端，等效于聚合日志。保守未改业务逻辑。

## 执行记录
- 已插桩 S1（usePlayer.readEnergy）与 S2（Spectrum.tick），check+build:renderer 通过，产物 index-Cx8dsUN4.js。
- 用户实弹日志（23 条 [DBG-SP][readEnergy]）：analyser=true, playing=true, len=64, 前4bin=200~255(sum=2313..2591/12, avg≈193~216)，energy=恒 1.0000。
- 判定：H1（bins 全 0）**拒绝**——bin 有大量满格数据；H3（归一化削太低）**拒绝**——energy 已封顶 1.0；H3'（数据不随音乐变化）**成立**——energy 恒 1.0。
- **根因**：`readEnergy` 只取前 12 个 bin（低频段）求平均，而 `createMediaElementSource` 下 analyser 低频格近满幅且 `smoothingTimeConstant` 平滑后，`sum/n` 恒≈200 → `energy≡1.0` 饱和。读者端 Spectrum 的 real 分支是 `6+56*shape*energy*jitter`，而 `jitter=0.72+0.28*sin(now/90+i*1.7)` 是纯时间正弦，与音乐无关；energy 恒定 1.0 时视觉完全由不受控的 jitter 主导 → 呈现「固定规律起伏、与音乐无关」。

## 结论
- **根因**：readEnergy 只取前 12 个低频 bin 均值再 /190，写代码掺 createMediaElementSource 下低频 bin 近乎满格，energy≡1.0 饱和；Spectrum 的 real 分支高度 = 6+56*shape*energy*jitter，而 jitter=0.72+0.28*sin(now/90+i*1.7) 是纯时间正弦，energy 恒定 1.0 时视觉完全被 jitter 主导 → 固定规律起伏、与音乐无关。
- **修复（真实频段逐柱驱动）**：新增 usePlayer.readSpectrumBars(count)，把 analyser 的 64 bin 按对数映射到 count 个柱，每柱取对应频段均值并做帧内动态归一化（除以本帧最大柱幅度），Spectrum 逐柱用真实频段能量、移除固定 jitter；readEnergy 也同步改为动态归一化，--guaq-pulse 随之联动。已移除两处 debug-point 插桩与 _dbgLst。
- **待用户实弹验证**：重启后播放，频谱柱应随歌曲各频段真实起伏、不再规则自转。