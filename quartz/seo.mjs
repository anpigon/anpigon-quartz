// Quartz 빌드 결과(public/)에 검색·AI 인용용 정보를 덧붙이는 후처리.
// 본문 원본은 건드리지 않고 생성된 HTML, sitemap.xml, robots.txt, llms.txt만 다룬다.
// 의존성 없음. 공개 페이지를 새로 만들지 않는다(sitemap은 Quartz가 낸 주소의 부분집합).
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, relative, sep } from "node:path"

const walk = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
  )

const unesc = (s) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, "&")
const esc = (s) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
const text = (html) =>
  unesc(
    html
      .replace(/<(script|style|svg|math)[\s\S]*?<\/\1>/g, " ")
      .replace(/<a [^>]*role="anchor"[\s\S]*?<\/a>/g, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim()
const clip = (s, n = 155) => (s.length <= n ? s : s.slice(0, n - 1).trimEnd() + "…")

const metaRe = (key) => new RegExp(`<meta (?:name|property)="${key}" content="([^"]*)"\\s*/?>`)
const getMeta = (h, key) => unesc(h.match(metaRe(key))?.[1] ?? "")
const setMeta = (h, attr, key, value) => {
  const tag = `<meta ${attr}="${key}" content="${esc(value)}"/>`
  return metaRe(key).test(h)
    ? h.replace(metaRe(key), () => tag)
    : h.replace("</head>", () => tag + "</head>")
}

const slugKey = (path) =>
  path
    .normalize("NFC")
    .split("/")
    .map((s) =>
      s.replace(/\s/g, "-").replace(/&/g, "-and-").replace(/%/g, "-percent").replace(/[?#]/g, ""),
    )
    .join("/")
    .toLowerCase()

// 원본 마크다운 frontmatter에 적힌 날짜만 믿는다(파일·git 시각은 빌드 환경마다 달라진다).
function frontmatterDates(contentDir) {
  const dates = new Map()
  if (!contentDir || !existsSync(contentDir)) return dates
  for (const file of walk(contentDir)) {
    if (!file.endsWith(".md")) continue
    const fm = readFileSync(file, "utf8").match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1]
    if (!fm) continue
    const read = (keys) => {
      for (const k of keys) {
        const v = fm.match(new RegExp(`^${k}:[ \\t]*["']?(\\d{4}-\\d{2}-\\d{2})`, "m"))?.[1]
        if (v && !Number.isNaN(Date.parse(v))) return v
      }
    }
    dates.set(slugKey(relative(contentDir, file).split(sep).join("/").slice(0, -3)), {
      modified: read(["updated", "modified", "lastmod"]),
      created: read(["created"]),
    })
  }
  return dates
}

const urlKey = (u) => {
  let p = new URL(u).pathname
  try {
    p = decodeURIComponent(p)
  } catch {}
  return p.normalize("NFC").replace(/\/index$/, "/")
}

export function optimize(publicDir, config) {
  const { host, siteName, contentDir, home = {}, gaNotice = false, llms, verification } = config
  const base = `https://${host}`
  const dates = frontmatterDates(contentDir)
  const pages = []

  for (const file of walk(publicDir)) {
    if (!file.endsWith(".html")) continue
    const rel = relative(publicDir, file).split(sep).join("/")
    const html = readFileSync(file, "utf8")
    // alias 리다이렉트 페이지는 그대로 둔다.
    if (/http-equiv="refresh"/.test(html) || !html.includes("</head>")) continue
    const slug = rel.slice(0, -5)
    const path = slug === "index" ? "" : slug.replace(/\/index$/, "/")
    const url = `${base}/${path}`
    const article = html.match(/<article[^>]*>([\s\S]*?)<\/article>/)?.[1] ?? ""
    const body = text(article)
    const isHome = rel === "index.html"
    const is404 = rel === "404.html"
    const isTag = rel === "tags.html" || rel.startsWith("tags/")
    const isListing = !isHome && html.includes('class="page-listing"') && body === ""
    const h1 = text(html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/)?.[1] ?? "")
    const title =
      (isHome && home.title) || unesc(html.match(/<title>([\s\S]*?)<\/title>/)?.[1] ?? h1)
    let description = (isHome && home.description) || getMeta(html, "description")
    if (!description || description === "설명 없음" || description === "No description provided")
      description = body ? clip(body) : `${h1 || title} 문서 목록 — ${siteName}`
    pages.push({
      file,
      rel,
      slug,
      url,
      html,
      h1,
      title,
      description,
      isHome,
      is404,
      noindex: is404 || isTag || isListing,
      date: dates.get(slugKey(slug)) ?? {},
    })
  }

  // 색인 대상끼리 제목이 겹치면 상위 폴더 이름을, 설명이 겹치면 제목을 붙인다.
  const count = (key) => {
    const m = new Map()
    for (const p of pages) if (!p.noindex) m.set(p[key], (m.get(p[key]) ?? 0) + 1)
    return m
  }
  // 한 단계로 안 갈리면 그 위 폴더까지 붙인다.
  for (let depth = 1; depth <= 6; depth++) {
    const titles = count("title")
    for (const p of pages) {
      if (p.noindex || titles.get(p.title) < 2) continue
      const folder = p.slug
        .replace(/\/index$/, "")
        .split("/")
        .slice(0, -1)
        .at(-depth)
      if (folder) p.title = `${p.title} — ${folder}`
    }
  }
  const descriptions = count("description")
  for (const p of pages)
    if (!p.noindex && descriptions.get(p.description) > 1)
      p.description = clip(`${p.title} — ${p.description}`)

  const byKey = new Map(pages.map((p) => [urlKey(p.url), p]))

  for (const p of pages) {
    let h = p.html
    if (h.includes("data-seo")) continue
    h = h.replace(/<title>[\s\S]*?<\/title>/, () => `<title>${esc(p.title)}</title>`)
    h = setMeta(h, "name", "description", p.description)
    h = setMeta(h, "property", "og:title", p.title)
    h = setMeta(h, "property", "og:description", p.description)
    h = setMeta(h, "name", "twitter:title", p.title)
    h = setMeta(h, "name", "twitter:description", p.description)
    h = h.replace('<meta name="og:site_name"', '<meta property="og:site_name"')
    if (!p.is404) {
      const canonical = `<link rel="canonical" href="${esc(p.url)}"/>`
      h = /<link rel="canonical"[^>]*>/.test(h)
        ? h.replace(/<link rel="canonical"[^>]*>/, () => canonical)
        : h.replace("</head>", () => canonical + "</head>")
      h = setMeta(h, "property", "og:url", p.url)
    }
    if (!p.isHome && !p.noindex) h = setMeta(h, "property", "og:type", "article")
    if (p.noindex) h = setMeta(h, "name", "robots", "noindex,follow")

    // h1은 하나만: 본문 안의 h1을 h2로 내린다(페이지 제목 h1이 따로 있을 때).
    if ((h.match(/<h1[\s>]/g)?.length ?? 0) > 1) {
      let kept = /<h1 class="article-title/.test(h)
      h = h.replace(/<h1([\s>][\s\S]*?)<\/h1>/g, (m, inner) => {
        if (m.startsWith('<h1 class="article-title')) return m
        if (!kept) return (kept = true), m
        return `<h2${inner}</h2>`
      })
    }
    h = h.replace(/<img (?![^>]*\balt=)/g, () => `<img alt="${esc(p.title)} 이미지" `)

    if (!p.noindex) {
      const image = getMeta(h, "og:image")
      const site = { "@type": "WebSite", name: siteName, url: `${base}/`, inLanguage: "ko-KR" }
      const graph = p.isHome
        ? [{ ...site, description: p.description }]
        : [
            {
              "@type": "Article",
              headline: p.h1 || p.title,
              description: p.description,
              url: p.url,
              mainEntityOfPage: p.url,
              inLanguage: "ko-KR",
              ...(image && { image }),
              ...(p.date.created && { datePublished: p.date.created }),
              ...(p.date.modified && { dateModified: p.date.modified }),
              isPartOf: site,
            },
          ]
      // 화면에 보이는 breadcrumb만 옮긴다.
      const nav = p.html.match(/<nav class="breadcrumb-container[^>]*>([\s\S]*?)<\/nav>/)?.[1]
      const crumbs = [...(nav ?? "").matchAll(/<a href(?:="([^"]*)")?[^>]*>([\s\S]*?)<\/a>/g)]
      if (crumbs.length > 1)
        graph.push({
          "@type": "BreadcrumbList",
          itemListElement: crumbs.map((c, i) => ({
            "@type": "ListItem",
            position: i + 1,
            name: text(c[2]),
            ...(c[1] && i < crumbs.length - 1
              ? { item: decodeURI(new URL(unesc(c[1]), p.url).href) }
              : { item: p.url }),
          })),
        })
      const ld = JSON.stringify({ "@context": "https://schema.org", "@graph": graph })
      h = h.replace(
        "</head>",
        () =>
          `<script type="application/ld+json" data-seo>${ld.replace(/</g, "\\u003c")}</script></head>`,
      )
    }

    if (gaNotice) {
      // 광고 기능과 Google signals를 끈다. GA 설정(config)보다 먼저 쌓아 둔다.
      h = h.replace(
        "</head>",
        () =>
          `<script data-seo data-persist="true" spa-preserve>(function(){var d=window.dataLayer=window.dataLayer||[];function g(){d.push(arguments)}g("set","allow_google_signals",false);g("set","allow_ad_personalization_signals",false)})()</script></head>`,
      )
      h = h.replace(
        /<\/footer>/,
        "<p data-seo>방문 통계에 Google Analytics를 사용합니다.</p></footer>",
      )
    }
    p.out = h
    writeFileSync(p.file, h)
  }

  // sitemap: Quartz가 낸 주소 중 색인 대상만. lastmod는 frontmatter에 적힌 수정일만.
  const sitemapFile = join(publicDir, "sitemap.xml")
  const listed = []
  if (existsSync(sitemapFile)) {
    const xml = readFileSync(sitemapFile, "utf8")
    const seen = new Set()
    for (const [, loc] of xml.matchAll(/<loc>([\s\S]*?)<\/loc>/g)) {
      const raw = unesc(loc.trim())
      const p = byKey.get(urlKey(raw.startsWith("http") ? raw : `https://${raw}`))
      if (!p || p.noindex || seen.has(p.url)) continue
      seen.add(p.url)
      listed.push(p)
    }
    const items = listed.map(
      (p) =>
        `<url><loc>${esc(new URL(p.url).href)}</loc>${p.date.modified ? `<lastmod>${p.date.modified}</lastmod>` : ""}</url>`,
    )
    writeFileSync(
      sitemapFile,
      `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${items.join("\n")}\n</urlset>\n`,
    )
  }

  const robots = join(publicDir, "robots.txt")
  if (!existsSync(robots))
    writeFileSync(robots, `User-agent: *\nAllow: /\n\nSitemap: ${base}/sitemap.xml\n`)

  if (llms) {
    const line = (p) =>
      `- [${p.title.replace(/[[\]]/g, "")}](${new URL(p.url).href}): ${clip(p.description, 120)}`
    const sections = llms.sections.map(([name, match]) => {
      const rows = listed.filter((p) => !p.isHome && match.test(p.rel))
      return rows.length ? `## ${name}\n\n${rows.map(line).join("\n")}\n` : ""
    })
    const homePage = pages.find((p) => p.isHome)
    writeFileSync(
      join(publicDir, "llms.txt"),
      `# ${siteName}\n\n> ${llms.summary}\n\n- [${homePage?.title ?? siteName}](${base}/): 첫 화면\n- [사이트맵](${base}/sitemap.xml): 공개 문서 전체 주소\n\n${sections.filter(Boolean).join("\n")}`,
    )
  }

  // Search Console 소유권 확인 파일. 색인·sitemap·llms.txt 대상이 아니다.
  if (verification)
    writeFileSync(join(publicDir, verification), `google-site-verification: ${verification}\n`)

  return {
    pages: pages.length,
    indexed: listed.length,
    noindex: pages.filter((p) => p.noindex).length,
    dated: listed.filter((p) => p.date.modified).length,
  }
}

// ── anpigon.pages.dev ─────────────────────────────────────────
export const optimizeSite = (publicDir, contentDir) =>
  optimize(publicDir, {
    host: "anpigon.pages.dev",
    siteName: "디지털 가든",
    contentDir,
    gaNotice: true,
    llms: {
      summary:
        "옵시디언으로 쓴 한국어 디지털 가든입니다. 인공지능, 개발, 생산성 도구, 세컨드 브레인에 관한 노트를 모았습니다.",
      sections: [
        ["인공지능 AI", /^🤖/],
        ["개발", /^🧑/],
        ["세컨드 브레인", /^🧠/],
        ["생산성 도구", /^🧰/],
      ],
    },
  })
