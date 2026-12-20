import { defineConfig } from "vitepress";

// The docs are published next to the app: the app lives at /<repo>/ and these pages at
// /<repo>/docs/. CI passes DOCS_BASE=/<repo>/docs/. Locally the base is just "/".
const base = process.env.DOCS_BASE ?? "/";
const repo = "https://github.com/vybex-dev/riglab";

export default defineConfig({
  title: "riglab",
  description: "Describe the ground. Watch a humanoid try to walk it. Docs for the browser RL simulator.",
  lang: "en-GB",
  base,
  cleanUrls: true,
  lastUpdated: true,
  // A dead link fails the build, so a renamed page cannot silently break the docs.
  ignoreDeadLinks: false,
  head: [["link", { rel: "icon", type: "image/svg+xml", href: `${base}favicon.svg` }]],
  themeConfig: {
    logo: { light: "/logo.svg", dark: "/logo-white.svg", alt: "riglab" },
    siteTitle: false,
    search: { provider: "local" },
    nav: [
      { text: "Live demo", link: "https://vybex-dev.github.io/riglab/#/challenge" },
      { text: "Getting started", link: "/getting-started" },
      { text: "Share links", link: "/share-links" },
      { text: "Results", link: "/results" },
      { text: "Failure ledger", link: "/failure-ledger" },
    ],
    sidebar: [
      {
        text: "Start here",
        items: [
          { text: "Highlights", link: "/highlights" },
          { text: "Getting started", link: "/getting-started" },
        ],
      },
      {
        text: "Using riglab",
        items: [
          { text: "Modes", link: "/modes" },
          { text: "Custom courses", link: "/custom-courses" },
          { text: "Walkthrough: build a course", link: "/walkthrough-course" },
          { text: "Room safety", link: "/room-safety" },
          { text: "Share links", link: "/share-links" },
        ],
      },
      {
        text: "Reference",
        items: [
          { text: "Challenge format", link: "/challenge-format" },
          { text: "How it works", link: "/how-it-works" },
          { text: "The robot", link: "/robot" },
          { text: "Architecture", link: "/architecture" },
        ],
      },
      {
        text: "Evidence",
        items: [
          { text: "Results", link: "/results" },
          { text: "Failure ledger", link: "/failure-ledger" },
          { text: "Known limitations", link: "/limitations" },
        ],
      },
      {
        text: "Train and deploy",
        items: [
          { text: "Training and releasing", link: "/training" },
          { text: "Walkthrough: crash to policy", link: "/walkthrough-train" },
          { text: "Releasing", link: "/release" },
          { text: "Walkthrough: add a course piece", link: "/walkthrough-course-piece" },
          { text: "Walkthrough: add a terrain type", link: "/walkthrough-terrain-type" },
          { text: "AI relay", link: "/ai-relay" },
        ],
      },
      {
        text: "Project",
        items: [
          { text: "Contributing", link: "/contributing" },
          { text: "Where things moved", link: "/moved" },
        ],
      },
    ],
    socialLinks: [{ icon: "github", link: repo }],
    editLink: { pattern: `${repo}/edit/main/docs/:path`, text: "Edit this page on GitHub" },
    outline: { level: [2, 3] },
    footer: { message: "Released under the Apache-2.0 licence.", copyright: "Copyright 2026 Harsh" },
  },
});
