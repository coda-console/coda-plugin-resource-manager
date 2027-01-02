// 底部那条导入进度（设计见 docs/design/phase-9.md 第 3 节）：只按 importer.state() 画。
// 节点只建一次、原地改：换掉按钮会让正在进行的点击落空。读屏只念标题（文件和状态变了才改），百分比不在念的那一块里。
import { h } from './dom.mjs';

const write = (node, text) => { if (node.textContent !== text) node.textContent = text; };

export function mountImportBar(el, { cancel, retry, dismiss }) {
  const lead = h('span', { class: 'imlead' }), name = h('span', { class: 'imname' }), tail = h('span', { class: 'imtail' });
  const title = h('div', { class: 'imtitle', role: 'status' }, lead, name, tail);
  const dir = h('span', { class: 'imdir' }), percent = h('span', { class: 'impercent' });
  const detail = h('div', { class: 'imdetail secondary' }, dir, percent);
  const lines = h('div', { class: 'imlines selectable', role: 'status' });
  const button = (label, run) => h('button', { class: 'link', onclick: run }, label);
  const retryButton = button('重试', retry), cancelButton = button('取消', cancel), okButton = button('好', dismiss);
  const fill = h('div', { class: 'imfill' });
  const progress = h('div', { class: 'improgress', role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100 }, fill);
  el.replaceChildren(h('div', { class: 'imrow' }, h('div', { class: 'imtext' }, title, detail, lines), retryButton, cancelButton, okButton), progress);
  let shownLines = null;

  function paint(state) {
    el.hidden = !state;
    if (!state) return;
    const { kind } = state;
    el.classList.toggle('stopped', kind === 'stopped');
    title.hidden = kind === 'results';
    detail.hidden = progress.hidden = kind !== 'progress';
    lines.hidden = kind !== 'results';
    retryButton.hidden = kind !== 'stopped';
    cancelButton.hidden = kind !== 'progress' && kind !== 'stopped';
    okButton.hidden = kind !== 'results';
    if (kind === 'results') {
      if (state.lines !== shownLines) lines.replaceChildren(...(shownLines = state.lines).map(line => h('p', {}, line)));
      return;
    }
    if (kind === 'cancelling') {
      write(lead, '正在取消…');
      write(name, '');
      return write(tail, '');
    }
    write(name, state.name);
    if (kind === 'stopped') {
      write(lead, '');
      return write(tail, state.maybe ? ` ${state.reason}` : ` 传到 ${state.percent}%，${state.reason}`);
    }
    write(lead, '正在导入 ');
    write(tail, state.total > 1 ? `（${state.index}/${state.total}）` : '');
    write(dir, state.dir ? `到 ${state.dir}` : '到工作目录最外层');
    write(percent, ` · ${state.percent}%${state.retrying ? '，连不上，正在重试…' : ''}`);
    fill.style.width = `${state.percent}%`;
    progress.setAttribute('aria-valuenow', state.percent);
    progress.setAttribute('aria-label', `导入 ${state.name}`);
  }

  return { paint };
}
