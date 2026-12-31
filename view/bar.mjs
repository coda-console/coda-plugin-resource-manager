// 页内工具条：资源页在 iPhone 上顶上单独的「返回」、文件页没有 coda.toolbar 时的按钮，按钮由页面给。
// 「返回」只在横屏出现（导航栏隐藏时），显示与否由 style.css 的媒体查询决定，这里一律画出来。
// 项：{ id, label, kind: 'button', glyph? }。有 glyph 的图标后面跟文字。
import { icon } from './icons.mjs';

export const EXIT = { id: 'exit', label: '返回', kind: 'button', glyph: 'back' };

// act(id)：被点的是哪一项。
export function paintBar(el, items, act) {
  el.hidden = false;
  el.replaceChildren(...items.map(item => {
    const button = document.createElement('button');
    if (item.glyph) button.append(icon(item.glyph, 20));
    button.append(Object.assign(document.createElement('span'), { textContent: item.label }));
    if (item.id === EXIT.id) button.classList.add('exit');
    button.addEventListener('click', () => act(item.id));
    return button;
  }));
}
