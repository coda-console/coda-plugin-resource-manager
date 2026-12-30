// 预览的显示方式状态机：纯逻辑，不碰 DOM。状态是 { group, mode, available }：
// group 由文件类别定，mode 由用户选，available 由内容能力定（3D 能否看文本、富文本的内容是不是文本）。
// 事件驱动，不靠入参推断：同类别换文件和后台刷新的入参可能完全相同，但前者要重置、后者要保留。
import { OpenCategory } from './protocol.mjs';

const GROUPS = {
  model: { modes: [['3d', '3D'], ['text', '文本']], categories: [OpenCategory.MODEL] },
  // 能照网页原样显示时的 HTML，排在 rich 前面先认；「阅读」就是 rich 的「预览」，记下的值两组通用。
  web: { modes: [['web', '网页'], ['preview', '阅读'], ['source', '源码']], categories: [OpenCategory.HTML] },
  rich: { modes: [['preview', '预览'], ['source', '源码']], categories: [OpenCategory.MARKDOWN, OpenCategory.HTML] },
};
const DEFAULTS = { model: '3d', rich: 'preview', web: 'web' };

export function createModes() {
  let group = null, mode = null, available = false, first = null; // first：打开时指定的富文本方式，内容到了用一次
  const groupOf = (category, web) => Object.keys(GROUPS).find(name => (name !== 'web' || web) && GROUPS[name].categories.includes(category)) ?? null;
  return {
    // 打开一个文件（含同类别换文件）：按类别定组，模式回默认，可用性等内容和能力来了再定。
    // preferred：上次看的方式，这一组里有才用。3D 直接回到文本时查看器不挂，能力探测不会来，按可用算。
    // web：这个文件能照网页原样显示。这一组不用读正文就能切，一直可用。
    open(category, preferred = null, web = false) {
      group = groupOf(category, web);
      first = GROUPS[group]?.modes.some(([value]) => value === preferred) ? preferred : null;
      mode = group && (first ?? DEFAULTS[group]);
      available = group === 'web' || (group === 'model' && first === 'text');
    },
    // 后台刷新同一个文件：什么都不变。
    refresh() {},
    // 重载、重试：富文本回「预览」；模型和网页那一组保持当前模式。
    reload() { if (group === 'rich') mode = DEFAULTS.rich; },
    // 3D 的文本能力探测（可能迟到）：只开关模型组的可用性，不改模式。
    capability(offersText) { if (group === 'model') available = offersText; },
    // 每次读取成功之后（含后台刷新）：只开关富文本组的可用性；从不可用变回可用时模式回「预览」。
    content(isText) {
      if (group !== 'rich') return;
      if (isText && !available) { mode = first ?? DEFAULTS.rich; first = null; }
      available = isText;
    },
    // 用户点切换：只认当前显示着的组里的模式；返回模式有没有变。
    select(next) {
      if (!this.buttons().some(({ value }) => value === next) || mode === next) return false;
      mode = next;
      return true;
    },
    isRichPreview: () => (group === 'rich' || group === 'web') && available && mode === 'preview',
    // 头部要画的按钮；这一组不可用时为空（模式栏收起）。
    buttons: () => (group && available ? GROUPS[group].modes.map(([value, label]) => ({ value, label, pressed: mode === value })) : []),
    state: () => ({ group, mode, available }),
  };
}
