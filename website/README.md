# hi harness website

The landing page is maintained in `index.html` with English and Simplified Chinese text in `copy.json`. The walkthrough uses bilingual copy in `demo.json` and the scene interactions in `assets/demo.js`. The illustrations, font and styles are in `assets/`. The homepage and docs share the product mark in `assets/brand.png`. The FAQ and README banners show hi bot waving. The demo uses a close-up avatar, and the desktop companion illustrations show hi bot working or resting. The Inter font license is included in the stylesheet. The header controls in `controls/` are shared with both editions of the [documentation](../docs/README.md).

## Blog

The homepage links to the English blog at `/blog/` and its Chinese edition at `/zh/blog/`. The article list follows the order in `blog/posts.json`. Each article has an English and a Chinese Markdown file under the same slug in `blog/`. Keep article images and videos in `assets/blog/<slug>/` so links can be shared without access to the source documents. The language menu opens the same article in the other language.

## Contributors

The [English](http://localhost:8080/contributors/) and [Chinese](http://localhost:8080/zh/contributors/) pages read `/assets/contributors.json` from the same host. The [Pages repository](https://github.com/hi-harness/hi-harness.github.io) refreshes the snapshot hourly from GitHub contributors and merged pull requests. The snapshot includes avatars so visitors can browse without reaching GitHub.

Keep this file when publishing a new static build. To preview with live data, run `curl -fSL https://hi-harness.github.io/assets/contributors.json -o dist/site/assets/contributors.json` after `pnpm site:build`. Without the snapshot the page links to GitHub's contributor list.

## Downloads

The homepage links Mac users to the [latest GitHub release](https://github.com/hi-harness/hi-harness/releases/latest) and Windows users to the [source build instructions](../docs/developers/source-dev.md#build-the-standalone-desktop-client). Other devices see the platform picker. iOS and Android are listed as coming soon. When a new package ships, update the links in `index.html`, device selection in `assets/home.js`, and labels in both languages in `copy.json`.

## Interactive demo

The [English workspace](http://localhost:8080/demo/) and [Chinese workspace](http://localhost:8080/zh/demo/) run the same four-week team reporting story as the embedded homepage demo. Sending the goal schedules four Friday reports at 16:00 and starts the simulated clock. Follow three projects through six updates each week. Choose whether the client receives six charts on the original date or all eight together four days later. The choice carries through subsequent updates and reports. Each report summarizes the three projects and links its six source messages. The schedule and saved writing preference can be inspected while the clock runs.

The homepage demo keeps a fixed height as events arrive and reports expand. When the content fits, scrolling over the demo scrolls the homepage. Longer conversations and reports scroll inside the content pane, and scrolling past either end continues down or up the page. The timeline follows incoming messages while the reader is at the bottom. The demo reveals the assistant’s replies and weekly reports a few words at a time. Readers who prefer reduced motion see the full text immediately.

The workspace runs in the browser with sample messages and model choices. It uses no credentials or external model calls. The sample catalog was checked on November 30, 2026 against the [OpenAI catalog](https://developers.openai.com/api/docs/models), [Claude catalog](https://platform.claude.com/docs/en/models/overview) and [DeepSeek model details](https://api-docs.deepseek.com/quick_start/pricing/).

## Preview or publish manually

From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm site:build
python3 -m http.server 8080 --directory dist/site
```

Open [the English homepage](http://localhost:8080/), [中文首页](http://localhost:8080/zh/), [English docs](http://localhost:8080/docs/) or [中文文档](http://localhost:8080/docs/zh/). Switching languages in the homepage header opens the translated homepage at the top. In the documentation, the language menu keeps the current article and section. The homepage and docs link to each other in the current language.

For `hi-harness.com`, run `HI_HARNESS_SITE_HOST=hi-harness.com pnpm site:build` to include the ICP registration link on both homepages. Leave the variable unset for GitHub Pages and other hosts.

For a manual release, upload the contents of `dist/site/` as one static site at the web root. It includes the homepage, its assets and both documentation editions. Keep the server's connection details and credentials outside this repository.
