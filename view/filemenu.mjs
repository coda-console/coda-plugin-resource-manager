// 文件的行菜单交给 Coda（coda.menu，Coda v0.3.109 起；设计见 docs/design/phase-7.md 第 3、4 节）：弹菜单、记号、结果的核对、弹不出来的退路。
// 菜单里有什么、做什么由页面给；哪些行用这份菜单也由页面定。
import { fileUrl } from './protocol.mjs';

// 交给 Coda 的地址：根目录加上文件真正在的相对路径（模块只在和看到的不一样时带 real），和双击交出去的是同一个字符串。根目录是 / 时不拼出两个斜杠。
export const addressOf = (root, row) => fileUrl(`${root.replace(/\/$/, '')}/${row.real ?? row.path}`);

// menu：页面自己的菜单（menu.mjs），press：按下反馈（press.mjs）；onMark()：记号变了，各画面据此在现有节点上重切。
export function createFileMenu({ coda, menu, press, onMark, doc = document }) {
  let epoch = 0; // 会话和根目录的轮次：变了（A→B→A 也算），在途的菜单结果整个作废
  let latest = 0; // 弹的第几个：记号和退路只归最近的一个
  let marked = null; // { view, path }：view 是 'tree'、'grid'、'search'
  const unmark = () => { if (marked) { marked = null; onMark(); } };

  return {
    marked: view => (marked?.view === view ? marked.path : null),
    // 换会话、换根目录：记号马上去掉，不等菜单的结果。
    invalidate() { epoch++; unmark(); },
    // at：{ x, y, width, height }；items：[{ id, label, icon, run }]；fallback()：弹不出来时在原来的位置弹页面自己的菜单。
    show({ file, at, items, view, path, fallback }) {
      menu.hide();
      press.reset();
      const mine = ++latest, asked = epoch, serial = menu.serial;
      marked = { view, path };
      onMark();
      // 菜单有了结果：最近的一个才去掉记号；返回会话和根目录是不是还是弹菜单时的。
      const settle = () => { if (mine === latest) unmark(); return epoch === asked; };
      let answer;
      try { answer = coda.menu({ file, at, items: items.map(({ id, label, icon }) => ({ id, label, icon })) }); }
      catch (error) { answer = Promise.reject(error); }
      Promise.resolve(answer).then(
        // 选了 Coda 的、没选就关了、又弹了一个新的都是 null；不认识的 id 不做。
        choice => { if (settle()) items.find(item => item.id === choice?.id)?.run(); },
        () => { if (settle() && mine === latest && menu.serial === serial && !doc.hidden) fallback(); },
      );
    },
  };
}
