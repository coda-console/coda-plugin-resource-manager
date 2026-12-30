// 透明图垫不垫底（设计 docs/design/phase-6.md 第 6 节），不碰 DOM：给缩小以后的 RGBA 像素，回图上主要是 'dark'、'light'，还是不用垫 null。
// 垫什么颜色、哪种外观下垫，在样式里。
export function inkOf(rgba) {
  let clear = 0, total = 0, dark = 0, light = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    const alpha = rgba[i + 3];
    if (alpha < 128) { clear++; continue; }
    const luma = (0.2126 * rgba[i] + 0.7152 * rgba[i + 1] + 0.0722 * rgba[i + 2]) / 255;
    total += alpha;
    if (luma < 0.3) dark += alpha; else if (luma > 0.7) light += alpha;
  }
  if (clear < rgba.length / 400) return null; // 透明的像素不到 1%，不算透明图
  if (dark > light && dark > total * 0.1) return 'dark';
  return light > dark && light > total * 0.1 ? 'light' : null;
}
