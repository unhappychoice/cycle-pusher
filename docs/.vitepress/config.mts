import {defineConfig} from "vitepress";

const repository = "https://github.com/unhappychoice/cycle-pusher";

export default defineConfig({
    title: "cycle-pusher",
    base: "/cycle-pusher/",
    rewrites: {"getting-started.md": "index.md"},
    themeConfig: {
        sidebar: [
            {text: "Getting started", link: "/"},
            {text: "API reference", link: "/api-reference"},
            {text: "Architecture", link: "/architecture"},
            {text: "FAQ and troubleshooting", link: "/troubleshooting"}
        ],
        socialLinks: [{icon: "github", link: repository}]
    },
    markdown: {
        config(md) {
            const normalize = md.normalizeLink;
            md.normalizeLink = url => normalize(url.replace(/^\.\.\//, `${repository}/blob/master/`));
        }
    }
});
