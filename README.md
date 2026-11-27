# 客观题导入

> objective-import 0.9.0 · HydroOJ 插件

新版自研插件：客观题导入。在「题库导入」里新增一项，上传 PDF / Markdown / TXT 试卷，先把原文件存进「我的文件」，再由 AI（本机 WebAI2API，通义/DeepSeek 都能用）改编成 HydroOJ 客观题（`{{ select(N) }}` 题面 + `objective` 答案配置）并自动建题；输出格式是「题面 Markdown + `===ANSWERS===` 答案块」，解析器也兼容 JSON。

## 演示视频

> [观看中文配音介绍视频](https://github.com/robinchen12/hydro-addon-objective-import/releases/tag/video)（1280×720，约 1 分钟）

## 功能

- 在「题库导入」里新增一项，上传 PDF / Markdown / TXT 试卷，先把原文件存进「我的文件」，再由 AI（本机 WebAI2API，通义/DeepSeek 都能用）改编成 HydroOJ 客观题（`{{ select(N) }}` 题面 + `objective` 答案配置）并自动建题
- 输出格式是「题面 Markdown + `===ANSWERS===` 答案块」，解析器也兼容 JSON

## 路由

`/problem/import/objective`；系统设置 → 客观题导入

## 安装

```bash
# 1. 放进 Hydro 的 addons 目录
git clone https://github.com/robinchen12/hydro-addon-objective-import.git /root/.hydro/addons/objective-import

# 2. 登记到 /root/.hydro/addon.json 的 addons 数组
#    形如 "/root/.hydro/addons/objective-import"

# 3. 重启
pm2 restart hydrooj
```

## 配置

安装后在「控制面板 → 系统设置」中搜索 `objective-import` 对应的配置项。部分插件需要先安装同站点的其他插件（如宠物/课程依赖硬币系统），请按「功能」一节说明准备。

## 兼容

- HydroOJ 5.x Community
- Node.js 18+

## License

MIT，详见 [LICENSE](./LICENSE)
