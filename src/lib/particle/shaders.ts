/**
 * 粒子空间的 GLSL ES 3.00 源码。
 *
 * 所有着色器都在这里集中管理：拆开写会让「改了 shader 却忘了改 uniform 名」这类错误
 * 分散在两个文件里，排查成本翻倍。
 *
 * 注释里的 ⚠️ 都是实测踩过的坑（docs/粒子空间方案.md §6.2 / §6.3），改动前请先读。
 */

/**
 * 全屏三角形顶点着色器。
 * 位置由 gl_VertexID 推出来，不需要任何顶点缓冲：
 *   id 0 → (-1,-1)   id 1 → (3,-1)   id 2 → (-1,3)
 * 这个三角形完全覆盖 NDC，uv 也随之线性插值，比四边形少一次对角线插值。
 */
export const QUAD_VERT = `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`

/**
 * 背景：暗色径向渐变 + 暗角 + 极轻噪点。
 *
 * 背景必须「几乎纯黑」。粒子空间的主角是发光的点云，背景一旦有亮度，
 * 点与背景的对比就塌了，整幅画面会发灰、像隔着一层雾看马赛克图。
 * 噪点不是装饰，是为了压 8-bit 渐变上的色带。
 */
export const BG_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 o;
uniform vec3 uBase;
uniform vec3 uPrimary;
uniform vec2 uRes;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

void main() {
  vec2 c = vUv - 0.5;
  c.x *= uRes.x / uRes.y;
  float r = length(c);
  vec3 col = uBase * 0.10;
  col += uPrimary * 0.085 * smoothstep(0.82, 0.0, r);
  col *= 1.0 - 0.88 * smoothstep(0.14, 1.0, r);
  col += (hash(vUv * uRes) - 0.5) * 0.004;
  o = vec4(max(col, 0.0), 1.0);
}`

/**
 * 星空顶点着色器。
 *
 * 分布由 renderer 生成（相机前方的扁盒），这里只负责旋转、闪烁与距离衰减。
 * 为什么不逐点错相位旋转：aSeed 是每点随机值，逐点旋转会把星场搅成噪点云，
 * 和封面点云踩过的是同一个坑（见 COVER_VERT 第 ⑥ 条）。
 */
export const STAR_VERT = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec2 aSeed;   // x: 闪烁相位 / y: 配色混合

uniform mat4 uProj;
uniform mat4 uView;
uniform float uTime;
uniform float uCameraZ;
uniform float uStarPx;
uniform float uHigh;                  // 高频能量：推闪烁速度
uniform vec3 uC1;
uniform vec3 uC2;
uniform vec3 uC3;

out vec3 vColor;
out float vAlpha;

void main() {
  // 整个星场绕 Y 轴缓慢旋转（单个角度）
  float a = uTime * 0.01;
  float c = cos(a), s = sin(a);
  vec3 p = vec3(c * aPos.x + s * aPos.z, aPos.y, -s * aPos.x + c * aPos.z);

  vec4 mv = uView * vec4(p, 1.0);
  gl_Position = uProj * mv;
  float dist = -mv.z;

  gl_PointSize = clamp(uStarPx * (uCameraZ / max(dist, 1.0)) * (0.55 + aSeed.x * 0.9), 1.0, 9.0);

  float speed = 1.1 + aSeed.x * 2.6 + uHigh * 3.0;
  float tw = 0.55 + 0.45 * sin(uTime * speed + aSeed.x * 6.2831);

  vec3 base = mix(mix(uC1, uC2, aSeed.y), uC3, step(0.72, aSeed.y));
  vColor = base * tw;
  // 远处淡出而不是硬截断，避免星在视野边缘「突然出现/消失」
  // 衰减区间要贴着实际距离范围（最近 ~10、最远 ~58）。原来写 74 起淡出，
  // 最远的星只剩 21% 透明度，屏幕上基本看不见。
  vAlpha = (0.30 + 0.55 * tw) * smoothstep(58.0, 10.0, dist);
}`

/**
 * 星空片元：软圆点。
 * 与封面点相比羽化范围更大（0.25→1.0），星点要「发虚」，不能像封面点那样实心。
 */
export const STAR_FRAG = `#version 300 es
precision highp float;
in vec3 vColor;
in float vAlpha;
out vec4 o;

void main() {
  vec2 q = gl_PointCoord - 0.5;
  float d = length(q) * 2.0;
  float a = 1.0 - smoothstep(0.25, 1.0, d);
  o = vec4(vColor * a, a * vAlpha);
}`

/**
 * 封面点云顶点着色器。
 *
 * 顶点属性见 types.ts 的 CLOUD_ATTRS：pos3 | color3 | size | phase | grad | lum | subject
 */
export const COVER_VERT = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec3 aColor;
layout(location = 2) in float aSize;
layout(location = 3) in float aPhase;
layout(location = 4) in float aGrad;
layout(location = 5) in float aLum;
layout(location = 6) in float aSubject;

uniform mat4 uProj;
uniform mat4 uView;
uniform mat4 uModel;
uniform float uTime;
uniform float uCameraZ;
uniform float uCellPx;        // 一格在屏幕上的**设备像素**尺寸
uniform float uPointSizeMul;
uniform float uReliefDepth;
uniform float uThickness;
uniform float uWaveAmp;
uniform float uWaveSpeed;
uniform float uEdgeRoughness;
uniform float uFogDensity;
uniform float uCoverAlpha;
uniform float uBrightness;
uniform float uHalfW;
uniform float uHalfH;
uniform float uRms;
uniform float uLow;
uniform float uOnset;
uniform float uFade;
uniform vec3 uPrimary;        // 封面主色：给暗部补一层底光

out vec3 vColor;
out float vAlpha;

void main() {
  vec3 p = aPos;

  // ① 边缘权重必须用**旋转前**的原始坐标算。旋转之后再算，散射会跟着转，
  //    和封面的实际边界错位，边缘会歪。
  float edge = smoothstep(0.50, 0.96, max(abs(p.x) / uHalfW, abs(p.y) / uHalfH));

  // ② 亮度浮雕：aLum 是独立的 sRGB 亮度（0..1），阈值 0.35 才有 sRGB 语义。
  //    ⚠️ 不要写成 dot(aColor, vec3(...))：aColor 已做 pow(2.2) 线性化，
  //    sRGB 0.5 的中调在这里只有 0.21，会全部落到阈值下方，浮雕整片塌陷。
  p.z += (aLum - 0.35) * uReliefDepth * (1.0 + uLow * 0.18);

  // ③ 每点厚度抖动：让点云有「体积」，而不是一层纸
  p.z += (aPhase - 0.5) * uThickness;

  // ④ 定向水波：主方向 + 二次谐波 + 斜向细波 + 逐点细颤
  vec2 dir = normalize(vec2(0.85, 0.35));
  float d = dot(p.xy, dir) + p.z * 0.6;
  float wave =
    sin(d * 5.5 + uTime * uWaveSpeed) * 0.55 +
    sin(d * 12.0 - uTime * uWaveSpeed * 1.7) * 0.25 +
    sin((p.x + p.y) * 9.0 + uTime * 2.3) * 0.20 +
    sin(uTime * 3.1 + aPhase * 6.2831) * 0.05;
  p.z += wave * uWaveAmp * (0.25 + uRms * 1.6);

  // ⑤ 边缘散射：越靠边越松，音频能量放大，形成一圈星尘
  float scatter = edge * uEdgeRoughness * (0.35 + uRms * 1.8);
  p.xy += normalize(p.xy + vec2(1e-4)) * scatter * 0.45;
  p.z += scatter * 1.10;

  // ⑥ 模型旋转（拖拽旋转 / 切歌转场），矩阵由 JS 每帧算好传进来。
  //    ⚠️ 不要在这里再叠一层 sin(uTime) 的自主摆动 —— 姿态必须只有一个来源，
  //    否则歌词读到的 yaw/pitch 会和点云的实际角度错开，两块就脱节了。
  p = (uModel * vec4(p, 1.0)).xyz;

  vec4 mv = uView * vec4(p, 1.0);
  gl_Position = uProj * mv;
  float dist = -mv.z;

  // ⑦ 点尺寸由投影几何推导，clamp 到硬件上限避免贴近相机时炸成几十像素。
  //    ⚠️ 不要再乘亮度系数：亮部点一变大会盖住相邻点，白色区域直接烧成一个白团。
  gl_PointSize = clamp(
    uCellPx * (uCameraZ / max(dist, 1.0)) * uPointSizeMul * aSize * (1.0 + uOnset * 0.35),
    1.0, 64.0
  );

  // ⑧ 颜色做适度对比拉伸，再由 Bloom 溢出光晕
  vColor = aColor * (0.85 + aLum * 1.5) * (1.0 + aGrad * 0.35) * uBrightness;

  // ⑨ 水波用亮度表达：z 起伏在正视透视下几乎不产生像素位移，
  //    纯靠 z 做出来的波肉眼看不见，波峰变亮才「流动」得起来
  vColor *= 1.0 + wave * 0.55 * uWaveAmp;

  // ⑩ 暗部底光：封面里的黑色剪影不补光会整块消失，画面下半部分变成空洞
  vColor += uPrimary * 0.11 * pow(1.0 - aLum, 1.6);

  // ⑪ 饱和度补偿：线性化 + ACES 会把封面主色压灰
  float gray = dot(vColor, vec3(0.2126, 0.7152, 0.0722));
  vColor = max(mix(vec3(gray), vColor, 1.38), 0.0);

  // ⑫ 雾相对**相机平面**归一：封面处恒为 1，只有被位移出去的点才衰减。
  //    ⚠️ exp(-dist*dist*density) 在 dist≈cameraZ、density=0.012 时得 0.031，
  //    封面只剩 3% 透明度，等于完全看不见。
  float fog = exp(-pow(max(dist - uCameraZ, 0.0), 2.0) * uFogDensity);

  // ⑬ uCoverAlpha 只在这里乘一次，片元不再乘
  vAlpha = clamp(uCoverAlpha, 0.0, 1.0) * fog * uFade * (0.80 + aLum * 0.30);
}`

/**
 * 点精灵片元。
 *
 * 实心圆 + 窄羽化。羽化范围一大（比如 0.06 那种）在 1~2px 的点上会糊成灰雾，
 * 整张封面就变成「打了马赛克的照片」而不是「一颗颗光点」。
 */
export const COVER_FRAG = `#version 300 es
precision highp float;
in vec3 vColor;
in float vAlpha;
out vec4 o;

void main() {
  vec2 q = gl_PointCoord - 0.5;
  float d = length(q) * 2.0;
  float a = 1.0 - smoothstep(0.55, 1.0, d);
  if (a <= 0.002) discard;
  // ⚠️ 只乘点精灵软边 a：uCoverAlpha / fog / uFade 都已在顶点乘进 vAlpha，
  //    这里再乘一次会让 alpha 被平方（0.9 → 0.81）
  o = vec4(vColor, a * vAlpha);
}`

// ────────────────────────────────────────────────────────────────────────────
// Bloom：亮度提取 → 逐级降采样 → 每级可分离高斯 → 逐级上采样加法叠加
//
// 为什么不用「一次性大半径模糊」：大半径高斯要几十个 tap，直接在全分辨率上做会把
// 48k 点的填充率预算吃光。分级做法每级只需 5 个 tap，靠「小图模糊 + 上采样」拿到
// 大半径的观感，总开销约 20 个 draw call。
// ────────────────────────────────────────────────────────────────────────────

/**
 * 亮度提取（半分辨率）。soft knee 让阈值附近平滑过渡，避免出现硬边光晕。
 */
export const BRIGHT_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 o;
uniform sampler2D uTex;
uniform float uThreshold;

void main() {
  vec3 c = texture(uTex, vUv).rgb;
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  float knee = max(uThreshold * 0.6, 1e-4);
  float soft = clamp(l - uThreshold + knee, 0.0, 2.0 * knee);
  soft = soft * soft / (4.0 * knee);
  float contrib = max(soft, l - uThreshold) / max(l, 1e-4);
  o = vec4(c * contrib, 1.0);
}`

/**
 * 降采样：4 次双线性采样 = 4×4 盒式，等效一次面积平均，保留高频不产生摩尔纹。
 */
export const DOWN_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 o;
uniform sampler2D uTex;
uniform vec2 uTexel;

void main() {
  vec3 s = texture(uTex, vUv + uTexel * vec2(-1.0, -1.0)).rgb;
  s += texture(uTex, vUv + uTexel * vec2(1.0, -1.0)).rgb;
  s += texture(uTex, vUv + uTexel * vec2(-1.0, 1.0)).rgb;
  s += texture(uTex, vUv + uTexel * vec2(1.0, 1.0)).rgb;
  o = vec4(s * 0.25, 1.0);
}`

/**
 * 可分离高斯（单方向）。5 个 tap 借线性采样等效 9 tap。
 * uDir 由调用方按「水平 = (1/w, 0) / 垂直 = (0, 1/h)」传入，两遍拼成一次 2D 模糊。
 */
export const BLUR_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 o;
uniform sampler2D uTex;
uniform vec2 uDir;

void main() {
  vec3 c = texture(uTex, vUv).rgb * 0.2270270270;
  c += texture(uTex, vUv + uDir * 1.3846153846).rgb * 0.3162162162;
  c += texture(uTex, vUv - uDir * 1.3846153846).rgb * 0.3162162162;
  c += texture(uTex, vUv + uDir * 3.2307692308).rgb * 0.0702702703;
  c += texture(uTex, vUv - uDir * 3.2307692308).rgb * 0.0702702703;
  o = vec4(c, 1.0);
}`

/**
 * 上采样（tent filter）。配合 `blendFunc(ONE, ONE)` 加法叠回上一级。
 *
 * 用加法而不是 mix：Bloom 的各级代表不同尺度的光晕，应该是「叠加」而不是「替换」，
 * 否则小半径的锐利光晕会被大半径的糊光晕盖掉，亮部看起来像一团雾。
 */
export const UP_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 o;
uniform sampler2D uTex;
uniform vec2 uTexel;

void main() {
  vec3 s = texture(uTex, vUv).rgb * 4.0;
  s += texture(uTex, vUv + uTexel * vec2(-1.0, 0.0)).rgb * 2.0;
  s += texture(uTex, vUv + uTexel * vec2(1.0, 0.0)).rgb * 2.0;
  s += texture(uTex, vUv + uTexel * vec2(0.0, -1.0)).rgb * 2.0;
  s += texture(uTex, vUv + uTexel * vec2(0.0, 1.0)).rgb * 2.0;
  s += texture(uTex, vUv + uTexel * vec2(-1.0, -1.0)).rgb;
  s += texture(uTex, vUv + uTexel * vec2(1.0, -1.0)).rgb;
  s += texture(uTex, vUv + uTexel * vec2(-1.0, 1.0)).rgb;
  s += texture(uTex, vUv + uTexel * vec2(1.0, 1.0)).rgb;
  o = vec4(s / 16.0, 1.0);
}`

/**
 * 合成到屏幕：ACES 近似 tone map + sRGB gamma。
 *
 * M0 阶段没有 Bloom，`uBloom` 强度恒为 0；M1 接入 bloom 链后只需把强度传进来，
 * 结构不用改。
 */
export const COMPOSITE_FRAG = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 o;
uniform sampler2D uScene;
uniform sampler2D uBloom;
uniform float uBloomStrength;

void main() {
  vec3 c = texture(uScene, vUv).rgb;
  if (uBloomStrength > 0.0) c += texture(uBloom, vUv).rgb * uBloomStrength;
  c = (c * (2.51 * c + 0.03)) / (c * (2.43 * c + 0.59) + 0.14);
  o = vec4(pow(clamp(c, 0.0, 1.0), vec3(1.0 / 2.2)), 1.0);
}`
