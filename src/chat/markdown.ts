import MarkdownIt from "markdown-it";
import DOMPurify from "dompurify";

// Replies are markdown: markdown-it with line breaks kept and bare http(s) links linked, raw HTML
// shown as text, not markup; then DOMPurify over the result. Links open in a new tab without an
// opener or referrer, and only http(s) and mailto links stay links.

const md = new MarkdownIt({ html: false, breaks: true, linkify: true });
md.linkify.set({ fuzzyLink: false });
const SAFE_LINK = /^(?:https?:|mailto:)/i;
md.validateLink = (url) => SAFE_LINK.test(url.trim());
// an image is only a link to it: nothing loads from the chat
md.renderer.rules.image = (tokens, i) => {
  const t = tokens[i]!,
    src = String(t.attrGet("src") ?? ""),
    alt = md.utils.escapeHtml(t.content || "image");
  return SAFE_LINK.test(src) ? `<a href="${md.utils.escapeHtml(src)}">${alt}</a>` : alt;
};

const ALLOWED_TAGS = [
  "p",
  "br",
  "hr",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "strong",
  "em",
  "s",
  "del",
  "code",
  "pre",
  "blockquote",
  "ul",
  "ol",
  "li",
  "a",
  "table",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
  "span",
];

DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName === "A") {
    const href = node.getAttribute("href") ?? "";
    if (!SAFE_LINK.test(href)) node.removeAttribute("href");
    node.setAttribute("target", "_blank");
    node.setAttribute("rel", "noopener noreferrer");
  }
});

/** markdown to safe HTML */
export function renderMarkdown(text: string): string {
  return DOMPurify.sanitize(md.render(text), {
    ALLOWED_TAGS,
    ALLOWED_ATTR: ["href", "title", "start", "colspan", "rowspan", "class"],
  });
}
