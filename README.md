# Zhihu Collection Exporter

把知乎收藏夹批量导出为本地 Markdown 笔记。

当前版本是一个**单文件油猴脚本**，适合先作为 v0.1 发布：

- 一条收藏导出为一个 Markdown 文件
- 每批生成一个 ZIP
- 支持断点继续
- 不依赖 JSZip
- 使用 store-only ZIP，优先保证稳定
- 支持 `pre/code/table/img/link/blockquote/list` 等基础 Markdown 转换
- 自动生成 frontmatter 元数据
- 自动生成 `index.md`、`README.md`、`raw/items.jsonl`、`raw/state.json`、`raw/failed.json`

> 这个项目只发布导出工具代码，不发布导出的知乎正文内容。

---

## 安装

1. 安装 Tampermonkey / Violentmonkey。
2. 新建脚本。
3. 复制 `zhihu-collection-exporter.user.js` 的全部内容。
4. 保存。
5. 打开知乎收藏夹页面：

```text
https://www.zhihu.com/collection/<collection_id>
```

6. 页面右上角会出现按钮：

```text
导出下一批 ZIP
```

---

## 使用建议

第一次建议每批输入：

```text
100
```

稳定后可以尝试：

```text
200
```

不建议一开始就导出 300 / 500 条，因为每条收藏正文长度差异很大，技术文章、长回答、图片较多的内容会让浏览器内存压力变大。

---

## 导出结构

每一批会生成一个 ZIP，例如：

```text
Zhihu_CPP_part001_00001-00100.zip
```

ZIP 内部结构：

```text
README.md
index.md
raw/
  items.jsonl
  failed.json
  state.json
问题回答/
  00001 - 示例标题.md
  00002 - 示例标题.md
```

---

## Markdown frontmatter 示例

```yaml
---
source: "zhihu"
collection: "CPP"
type: "article"
title: "C++元编程之Parser Combinator"
author: "netcan"
url: "https://zhuanlan.zhihu.com/p/xxxxxx"
question_id: ""
content_id: "249005405"
source_key: "zhihu:article:no-question:xxxxx:xxxxx"
content_hash: "xxxxxxxx"
exported_at: "2026-05-26T00:00:00.000Z"
status: "imported_from_zhihu_collection_api"
quality_flags:
  - ok
---
```


请在继续分发时保留原始作者与 MIT 协议说明。
