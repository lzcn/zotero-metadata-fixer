# Metadata Fixer

<img src="icons/icon-256.png" width="64" height="64" alt="Metadata Fixer" />

[English](README.md) | **简体中文**

查找正式发表版本，在原 Zotero 条目中修复元数据。

## 安装与使用

需要 Zotero 10。从 [Releases](https://github.com/lzcn/zotero-metadata-fixer/releases/latest) 下载 XPI，通过 **工具 → 插件 → 从文件安装插件** 安装。

选中一篇或多篇论文，右键选择**更新元数据**或**更新 PDF**。处理期间可以继续添加条目；同一批次的同一条目只执行一次，队列按添加顺序执行。结果窗口逐行显示结果，鼠标悬停可查看详情，点击行可选中对应条目。取消或关闭窗口会停止未完成的工作。

**更新元数据**会读取当前条目的标识符和元数据。对于 arXiv 预印本，先检查是否有已核验的正式发表版本；找到后在原条目上升级，并按正式记录重写书目字段。否则按当前标识符或标题检索权威记录，找到核验通过的匹配后重写书目字段。已有字段可能被覆盖，来源缺少的值不会清空用户字段。未核验或存在冲突的结果不改写条目。

同时查找已核验论文缺失的 PDF，并检查是否有更新的 PDF，已转为正式版且保留 arXiv 标识的条目也适用。出版社下载失败时保留原 PDF；PDF 步骤失败不会撤销已保存的元数据更新。

**更新 PDF** 只处理附件，保留条目类型和元数据。它会补齐缺失的 PDF，也会立即检查已有 PDF 的新版。对 arXiv 论文，优先查找已核验的正式版，否则检查最新的预印本。

右键菜单中的**查找全文**只补缺失的文件。插件先查出版社，缺少 PDF 且有 DOI 时再通过 Zotero 查找开放获取副本，优先正式版，其次是已接收稿。批量选择时，仅将插件不支持的条目（如只有 PMCID 的论文）交给 Zotero 单独处理。此时可能同时看到两个进度窗口。

**浏览器补全 PDF** 默认关闭，首次使用需安装配套扩展。使用 Chrome 时，解压 `dist/metadata-fixer-browser.zip`，在 `chrome://extensions` 开启开发者模式，点击**加载已解压的扩展程序**并选择该目录。在 Zotero 的 **Metadata Fixer** 设置中，将**浏览器补全 PDF** 设为 **Google Chrome**（macOS）或**默认浏览器**。请选择已安装扩展且有机构访问权限的浏览器。

常规下载失败时，**更新元数据**、**更新 PDF** 和**查找全文**会自动使用浏览器会话。扩展在 HTTPS 论文页上识别标准 PDF 链接和部分出版社的中转页，与 Zotero 核对论文身份后，将 PDF（最大 100 MiB）直接传回当前条目。扩展不导出 Cookie，也不扫描下载目录。

ScienceDirect 的正文由浏览器按出版社文件名保存到系统下载目录。插件只检查这个确切文件，核对内嵌 DOI 后复制进 Zotero，保留下载原件。已有下载文件仅用于补缺。要全程无需操作，Chrome 需使用系统默认下载目录，并关闭下载前询问保存位置。

新网站首次使用可能需要授权。自动模式会跳过持续要求登录或人机验证的论文，不弹出手动重试窗口。可在传输页跳过单篇，或在 Zotero 中取消整批任务。

未安装扩展时，如有**验证并重试**按钮，可点击它，在 Zotero 中完成验证。ScienceDirect 提供**用浏览器打开**，避免在 Zotero 中反复验证。自动下载失败且条目缺少 PDF 时，可将下载好的单个 PDF 拖到对应结果行，原文件会保留。

有 Zotero 批注时，跳过 PDF 更新，元数据仍可保存。**不再扫描外部编辑器写入 PDF 的内嵌批注。** 新版核验成功后，旧主 PDF 移入回收站，内嵌批注可能只保留在旧文件中。笔记、集合、标签、关系和补充文件均保留。检索期间编辑条目会停止更新。

## 设置

- 使用 Metadata Fixer 查找全文，默认开启。关闭后恢复 Zotero 原生操作。
- 单篇下载受阻时自动在 Zotero 中打开论文，默认关闭。只自动打开 DOI 链接和已识别的 HTTPS 出版页面。此选项不会在 Zotero 中打开 ScienceDirect。
- 默认在标题列显示 LaTeX 公式，例如将 `$\ell_1$` 的源码显示为 ℓ₁。支持 `$$...$$`、`\(...\)` 和 `\[...\]`，无法解析的公式保留原文。此设置只影响列表显示，编辑、检索和引用仍使用原始标题。
- 论文集名称使用原名、标准全名或缩写。
- 在 Zotero 原生列显示出版物简称。请关闭 Zotero Style 的 Publication Column，避免冲突。

检索使用 Zotero 翻译器及学术元数据服务，跳过冲突或未核验的结果。手动运行更新，通过 XPI 安装插件更新。

## 更新流程

已有正式 DOI 时，先按 DOI 查询，再考虑标题检索。DOI 记录一致，且标题或作者能佐证身份时，可以修正错误元数据；仅大小写、标点不同则保留原样。没有标识符确认时，仍须通过标题匹配。若权威来源自身也有错误，不能仅靠该来源纠正。

已有正式 DOI 交由 Zotero 翻译器处理，并以 DOI 内容协商和 Crossref/OpenAlex/DataCite 单条记录补充作为回退。没有正式 DOI 时，按以下顺序检索：

1. 检查条目网址和可唯一定位论文的 CVPR 附件链接，核验正式发表记录。
2. 根据会议和年份线索（包括 Extra 中的 `Conference:`）查找官方论文列表。
3. 跟随预印本服务器的发表链接，并检查新发现的会议线索。
4. 依次检索 Crossref/OpenAlex、DBLP/OpenReview、Semantic Scholar/PubMed，最后尝试 Google Scholar 或出版社搜索。

找到可靠匹配后停止检索；来源不可访问或无法核验时继续回退，强匹配存在冲突时停止自动更新。每次检索只尝试一次同一会议的官方列表。请求跨批次共享缓存、限流和冷却，同一批次内复用已接受的 arXiv 记录、会议列表和共享响应，访问受限时暂停该来源。

候选 HTTP(S) 页面和单条 BibTeX 交由 Zotero 翻译器读取，并核对标题、作者、出版类型、出版物和发表状态。已核验索引提供 BibTeX 时，优先使用它，再按需请求页面。会议、期刊名称及出版社域名无需预先列入目录。OpenAlex 出版页面和 PubMed 记录不会因缺少 DOI 被丢弃。冲突或无法核验的匹配不改写条目。未提供的 DOI 和其他字段留空。

自动转为正式版本需要已完成的标识符核验、接收记录、官方论文集页面或索引明确提供的发表证据。仅有引用字段或作者提供的 BibTeX 不证明已经发表。作者核验比较名字或首字母。双方提供多位作者时交叉核对共同作者，同姓不能掩盖名字冲突。证据标记仅供本次核验，不写入文献库。

会议网站集成支持 CVPR、NeurIPS（NIPS）、ICML 和 ICLR。带 `[cs.CV]` 标记且缺少会议线索的 arXiv 条目，在结构化索引未查到匹配时还会按条目年份查找 CVPR 目录。线索仅用于定位记录，不证明已接收。OpenReview 投稿状态以及主会、workshop 身份分别核验。同一批次复用已接收的 OpenReview 记录，供论坛核验和元数据读取使用，保留存在冲突的会议身份。来源不可访问时尝试同一出版记录的公开来源。

```mermaid
flowchart LR
  A[更新元数据] --> B[核验正式版本并更新原条目]
  B -->|arXiv 或缺少 PDF| D{无 Zotero 批注?}
  D -->|arXiv| E[比较附件实际版本与 arXiv 版本]
  D -->|已发表| F[检查出版社 PDF 校验标记与哈希]
  E --> G[核验成功后替换旧主 PDF]
  F --> G
```

arXiv 版本来自附件首页或经过哈希核验的下载缓存，不根据条目元数据猜测。无法识别本地版本时下载并比较文件哈希。正式版 PDF 保留条件请求和文件去重。核验成功的新版会替换旧主 PDF，包括从 arXiv 转为正式发表版的情况。原条目 ID 和补充文件均会保留。

结果窗口以 Bear 配色为基础，采用固定样式、紧凑表格和系统字体。颜色跟随系统的浅色或深色外观。设置页使用 Zotero 原生控件。

## 开发

需要 Node.js 22.13+（22.x）或 24+。

```sh
npm ci
npm run check
npm run build
```

产物：`dist/zotero-metadata-fixer.xpi`。`npm run test:host` 使用临时 Zotero 目录。`npm run release` 在 `release/v<版本>/` 准备本地文件，不上传。

## 致谢

感谢 [Federico Torrielli 及贡献者](https://github.com/federicotorrielli/zotero-metadata-hunter)（Metadata Hunter）、[AllanChain 及贡献者](https://github.com/AllanChain/zotero-arxiv-workflow)（arXiv Workflow）、[northword 及贡献者](https://github.com/northword/zotero-format-metadata)（Linter for Zotero）以及 [Zotero 翻译器贡献者](https://github.com/zotero/translators)。

## 许可证

Copyright © 2026 Zhi Lu. [AGPL-3.0-or-later](LICENSE)。代码借助 ChatGPT 和 DeepSeek 开发。
