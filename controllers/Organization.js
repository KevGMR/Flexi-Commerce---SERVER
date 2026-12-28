const express = require("express");
const crypto = require("crypto");

const router = express.Router();

const Organization = require("../models/Organization");
const UserOrganization = require("../models/UserOrganization");
const Invitation = require("../models/Invitation");
const User = require("../models/User");
const { getPermissionsForRole, PERMISSIONS } = require("../config/permissions");
const { verifyToken, requireOrganization } = require("../middleware/auth");
const { getEffectivePermissionsForMembership, getMembershipPermissionsForRole } = require("../utils/effectivePermissions");
const { logTokenEvent } = require("../services/auditLogger");
const { sendOrganizationInvitation } = require("../services/emailNotifier");
const { loginLimiter } = require("../middleware/rateLimiter");
const vercel = require("../services/vercel");
const secretBox = require("../services/secretBox");
const { extractDeviceId } = require("../middleware/auth");

const VALID_TAX_MODES = ["inclusive", "exclusive"];

const HOMEPAGE_SECTION_TYPES = [
  "hero",
  "hero-slider",
  "featured-products",
  "collection",
  "rich-text",
  "trust-strip",
  "banner",
  "featured-category",
  "image-text",
  "announcement",
  "faq",
  "newsletter",
];

const PAGE_SLUGS = ["about", "contact", "shipping", "returns", "privacy"];
const MAX_PAGE_BLOCKS = 100;
const MAX_PAGE_TEXT_CHARS = 20000;
const ALLOWED_LINK_RE = /^(\/|https?:\/\/|mailto:|tel:)/i;
const ALLOWED_CTA_HREF_RE = /^(\/|https?:\/\/)/i;

function isSafeHref(val, pattern = ALLOWED_LINK_RE) {
  if (typeof val !== "string") return false;
  const trimmed = val.trim();
  if (!trimmed) return false;
  if (/^(javascript|data|vbscript):/i.test(trimmed)) return false;
  return pattern.test(trimmed);
}

function sanitizeTiptapNode(node, depth, stats) {
  if (!node || typeof node !== "object" || depth > 6) return null;
  if (stats.blocks >= MAX_PAGE_BLOCKS || stats.chars >= MAX_PAGE_TEXT_CHARS) {
    return null;
  }

  const type = node.type;
  if (type === "text") {
    if (typeof node.text !== "string") return null;
    const remaining = MAX_PAGE_TEXT_CHARS - stats.chars;
    if (remaining <= 0) return null;
    const text = node.text.slice(0, remaining);
    stats.chars += text.length;

    const marks = Array.isArray(node.marks)
      ? node.marks
          .map((m) => {
            if (!m || typeof m !== "object") return null;
            if (
              m.type === "bold" ||
              m.type === "italic" ||
              m.type === "strike" ||
              m.type === "code"
            ) {
              return { type: m.type };
            }
            if (m.type === "link" && isSafeHref(m.attrs?.href)) {
              return {
                type: "link",
                attrs: {
                  href: m.attrs.href.trim().slice(0, 500),
                  target: m.attrs?.target === "_blank" ? "_blank" : null,
                },
              };
            }
            return null;
          })
          .filter(Boolean)
      : undefined;

    return marks && marks.length
      ? { type: "text", text, marks }
      : { type: "text", text };
  }

  const blockTypes = new Set([
    "paragraph",
    "heading",
    "bulletList",
    "orderedList",
    "listItem",
    "blockquote",
    "codeBlock",
    "horizontalRule",
    "image",
  ]);
  if (!blockTypes.has(type)) return null;

  stats.blocks += 1;

  if (type === "horizontalRule") {
    return { type: "horizontalRule" };
  }

  if (type === "image") {
    const src =
      typeof node.attrs?.src === "string"
        ? node.attrs.src.trim().slice(0, 600)
        : "";
    if (!isSafeHref(src, ALLOWED_CTA_HREF_RE)) return null;
    return {
      type: "image",
      attrs: {
        src,
        alt:
          typeof node.attrs?.alt === "string"
            ? node.attrs.alt.slice(0, 200)
            : "",
        title:
          typeof node.attrs?.title === "string"
            ? node.attrs.title.slice(0, 200)
            : "",
      },
    };
  }

  const attrs = {};
  if (type === "heading") {
    const level = Number(node.attrs?.level);
    attrs.level = [1, 2, 3, 4].includes(level) ? level : 2;
  }

  const content = Array.isArray(node.content)
    ? node.content
        .map((child) => sanitizeTiptapNode(child, depth + 1, stats))
        .filter(Boolean)
    : [];

  return Object.keys(attrs).length
    ? { type, attrs, content }
    : { type, content };
}

function validateWebsitePages(input) {
  if (input === undefined) return { ok: true, pages: undefined };
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, error: "website.pages must be an object" };
  }

  const nextPages = {};
  for (const slug of PAGE_SLUGS) {
    const raw = input[slug];
    if (!raw || typeof raw !== "object") {
      nextPages[slug] = {
        title: "",
        seoDescription: "",
        doc: { type: "doc", content: [] },
        updatedAt: null,
      };
      continue;
    }

    const title =
      typeof raw.title === "string" ? raw.title.trim().slice(0, 140) : "";
    const seoDescription =
      typeof raw.seoDescription === "string"
        ? raw.seoDescription.trim().slice(0, 320)
        : "";

    const rawDoc =
      raw.doc && typeof raw.doc === "object"
        ? raw.doc
        : { type: "doc", content: [] };
    const stats = { blocks: 0, chars: 0 };
    const content = Array.isArray(rawDoc.content)
      ? rawDoc.content
          .map((node) => sanitizeTiptapNode(node, 1, stats))
          .filter(Boolean)
      : [];

    nextPages[slug] = {
      title,
      seoDescription,
      doc: { type: "doc", content },
      updatedAt: new Date(),
    };
  }

  return { ok: true, pages: nextPages };
}

/**
 * Validate the homepage.sections array. Returns { ok: true, sections } on
 * success, { ok: false, error } on failure. Rejects unknown types and
 * validates per-type config shapes. Never trusts client input.
 */
function validateHomepageSections(input) {
  if (input === undefined) return { ok: true, sections: undefined };
  if (!Array.isArray(input)) {
    return { ok: false, error: "homepage.sections must be an array" };
  }
  if (input.length > 30) {
    return { ok: false, error: "Maximum 30 sections allowed" };
  }

  const seenIds = new Set();
  const sections = [];

  for (let i = 0; i < input.length; i++) {
    const s = input[i];
    if (!s || typeof s !== "object") {
      return { ok: false, error: `Section ${i} is not an object` };
    }
    if (!s.id || typeof s.id !== "string") {
      return { ok: false, error: `Section ${i} is missing an id` };
    }
    if (seenIds.has(s.id)) {
      return { ok: false, error: `Section id "${s.id}" is duplicated` };
    }
    seenIds.add(s.id);

    if (!HOMEPAGE_SECTION_TYPES.includes(s.type)) {
      return {
        ok: false,
        error: `Section ${i} has an invalid type "${s.type}"`,
      };
    }

    const config = s.config || {};
    const check = validateSectionConfig(s.type, config, i);
    if (!check.ok) return check;

    sections.push({
      id: s.id,
      type: s.type,
      visible: s.visible !== false,
      config: check.config,
    });
  }

  return { ok: true, sections };
}

function validateSectionConfig(type, config, i) {
  const str = (v, max = 500) =>
    typeof v === "string" ? v.slice(0, max) : "";
  const num = (v, min, max, fallback) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
  };

  switch (type) {
    case "hero": {
      const align = ["left", "center", "right"].includes(config.align)
        ? config.align
        : "left";
      return {
        ok: true,
        config: {
          eyebrow: str(config.eyebrow, 40),
          heading: str(config.heading, 120),
          subheading: str(config.subheading, 240),
          ctaLabel: str(config.ctaLabel, 40),
          ctaHref: str(config.ctaHref, 300),
          imageUrl: str(config.imageUrl, 600),
          imageUrlMobile: str(config.imageUrlMobile, 600),
          alt: str(config.alt, 120),
          align,
          fullHeight: config.fullHeight === true,
        },
      };
    }

    case "hero-slider": {
      const navStyle = ["arrows", "pills", "both", "none"].includes(
        config.navigationStyle,
      )
        ? config.navigationStyle
        : "both";
      const rawSlides = Array.isArray(config.slides)
        ? config.slides.slice(0, 8)
        : [];
      const slides = rawSlides.map((sl) => {
        const s = sl && typeof sl === "object" ? sl : {};
        const align = ["left", "center", "right"].includes(s.align)
          ? s.align
          : "left";
        const ctaHrefRaw = str(s.ctaHref, 300).trim();
        const ctaHref = isSafeHref(ctaHrefRaw, ALLOWED_CTA_HREF_RE)
          ? ctaHrefRaw
          : "";
        const imageUrlRaw = str(s.imageUrl, 600).trim();
        const imageUrl = isSafeHref(imageUrlRaw, ALLOWED_CTA_HREF_RE)
          ? imageUrlRaw
          : "";
        const imageUrlMobileRaw = str(s.imageUrlMobile, 600).trim();
        const imageUrlMobile = isSafeHref(imageUrlMobileRaw, ALLOWED_CTA_HREF_RE)
          ? imageUrlMobileRaw
          : "";
        return {
          eyebrow: str(s.eyebrow, 40),
          heading: str(s.heading, 120),
          subheading: str(s.subheading, 240),
          ctaLabel: str(s.ctaLabel, 40),
          ctaHref,
          imageUrl,
          imageUrlMobile,
          alt: str(s.alt, 120),
          align,
        };
      });

      return {
        ok: true,
        config: {
          autoplay: config.autoplay !== false,
          intervalMs: num(config.intervalMs, 1000, 30000, 5000),
          fullHeight: config.fullHeight === true,
          navigationStyle: navStyle,
          slides,
        },
      };
    }

    case "featured-products": {
      const mode = config.mode === "manual" ? "manual" : "latest";
      const manualIds = Array.isArray(config.productIds)
        ? config.productIds.filter((id) => typeof id === "string").slice(0, 24)
        : [];
      return {
        ok: true,
        config: {
          heading: str(config.heading, 120),
          subheading: str(config.subheading, 240),
          mode,
          productIds: manualIds,
          limit: num(config.limit, 1, 24, 8),
        },
      };
    }

    case "collection": {
      return {
        ok: true,
        config: {
          heading: str(config.heading, 120),
          subheading: str(config.subheading, 240),
          collectionSlug: str(config.collectionSlug, 200),
          limit: num(config.limit, 1, 24, 8),
        },
      };
    }

    case "rich-text": {
      return {
        ok: true,
        config: {
          heading: str(config.heading, 120),
          body: str(config.body, 4000),
        },
      };
    }

    case "trust-strip": {
      const items = Array.isArray(config.items)
        ? config.items.slice(0, 4).map((it) => ({
            title: str(it?.title, 80),
            body: str(it?.body, 240),
          }))
        : [];
      return {
        ok: true,
        config: { items },
      };
    }

    case "banner": {
      const bannerAlign = ["left", "center"].includes(config.align)
        ? config.align
        : "left";
      return {
        ok: true,
        config: {
          heading: str(config.heading, 120),
          subheading: str(config.subheading, 240),
          ctaLabel: str(config.ctaLabel, 40),
          ctaHref: str(config.ctaHref, 300),
          imageUrl: str(config.imageUrl, 600),
          imageUrlMobile: str(config.imageUrlMobile, 600),
          href: str(config.href, 300),
          alt: str(config.alt, 120),
          align: bannerAlign,
        },
      };
    }

    case "featured-category": {
      const slugs = Array.isArray(config.categorySlugs)
        ? config.categorySlugs
            .filter((s) => typeof s === "string")
            .slice(0, 6)
        : [];
      return {
        ok: true,
        config: {
          heading: str(config.heading, 120),
          subheading: str(config.subheading, 240),
          categorySlugs: slugs,
        },
      };
    }

    case "image-text": {
      const position = config.imagePosition === "right" ? "right" : "left";
      return {
        ok: true,
        config: {
          heading: str(config.heading, 120),
          subheading: str(config.subheading, 240),
          body: str(config.body, 2000),
          imageUrl: str(config.imageUrl, 600),
          imageUrlMobile: str(config.imageUrlMobile, 600),
          alt: str(config.alt, 120),
          imagePosition: position,
          ctaLabel: str(config.ctaLabel, 40),
          ctaHref: str(config.ctaHref, 300),
        },
      };
    }

    case "announcement": {
      const tone = ["brand", "ink", "muted"].includes(config.tone)
        ? config.tone
        : "muted";
      return {
        ok: true,
        config: {
          text: str(config.text, 200),
          href: str(config.href, 300),
          tone,
        },
      };
    }

    case "faq": {
      const items = Array.isArray(config.items)
        ? config.items
            .slice(0, 12)
            .map((it) => ({
              question: str(it?.question, 200),
              answer: str(it?.answer, 1000),
            }))
            .filter((it) => it.question.trim() || it.answer.trim())
        : [];
      return {
        ok: true,
        config: {
          heading: str(config.heading, 120),
          subheading: str(config.subheading, 240),
          items,
        },
      };
    }

    case "newsletter": {
      const tone = ["brand", "accent", "muted"].includes(config.tone)
        ? config.tone
        : "muted";
      return {
        ok: true,
        config: {
          heading: str(config.heading, 120),
          subheading: str(config.subheading, 240),
          placeholder: str(config.placeholder, 80),
          buttonLabel: str(config.buttonLabel, 40),
          successMessage: str(config.successMessage, 200),
          tone,
        },
      };
    }

    default:
      return { ok: false, error: `Unknown section type "${type}"` };
  }
}

router.get("/", verifyToken, async (req, res) => {
  const memberships = await UserOrganization.find({ userId: req.user.userId, status: "active" })
    .populate("organizationId").lean();
  const orgs = memberships.map(m => ({
    ...m.organizationId,
    role: m.role,
    permissions: m.permissions,
  }));
  return res.json({ organizations: orgs });
});

const RefreshToken = require("../models/RefreshToken");
const {
  generateAccessToken,
  generateRefreshToken,
  getRefreshCookieOptions,
} = require("../utils/tokenManager");

router.post("/:organizationId/switch", verifyToken, extractDeviceId, async (req, res) => {
  try {
    const { organizationId } = req.params;
    const userId = req.user.userId;

    const membership = await UserOrganization.findOne({
      userId,
      organizationId,
      status: "active",
    }).lean();

    if (!membership) {
      return res
        .status(403)
        .json({ error: "You are not a member of that organization" });
    }

    const org = await Organization.findById(organizationId)
      .select("_id name slug status")
      .lean();

    if (!org || org.status !== "active") {
      return res
        .status(404)
        .json({ error: "Organization not found or inactive" });
    }

    const effective = await getEffectivePermissionsForMembership({
      userId,
      organizationId,
    });
    const perms = effective?.permissions || membership.permissions || [];

    await RefreshToken.updateMany(
      { userId, deviceId: req.deviceId, revoked: false },
      {
        revoked: true,
        revokedAt: new Date(),
        revokedReason: "role_changed",
      },
    );

    const newAccessToken = generateAccessToken(
      userId,
      membership.role,
      perms,
      req.deviceId,
      organizationId,
    );

    const { token: newRefreshToken } = await generateRefreshToken(
      userId,
      req.deviceId,
      req.ip,
      req.get("user-agent"),
      organizationId,
      req.deviceName,
    );

    res.cookie("refreshToken", newRefreshToken, getRefreshCookieOptions());

    const allMemberships = await UserOrganization.find({
      userId,
      status: "active",
    })
      .populate("organizationId", "name slug status")
      .lean();

    await logTokenEvent(
      userId,
      organizationId,
      "org_switched",
      req.ip,
      req.get("user-agent"),
      { details: `Switched to ${org.name}` },
    );

    return res.status(200).json({
      message: "Switched organization",
      accessToken: newAccessToken,
      organization: {
        _id: org._id,
        name: org.name,
        slug: org.slug,
        role: membership.role,
        permissions: perms,
        locations: membership.locations || [],
      },
      organizations: allMemberships.map((m) => ({
        organizationId: m.organizationId._id,
        name: m.organizationId.name,
        slug: m.organizationId.slug,
        role: m.role,
        status: m.organizationId.status,
        locations: m.locations || [],
      })),
    });
  } catch (error) {
    console.error("Error switching organization:", error);
    return res.status(500).json({ error: "Failed to switch organization" });
  }
});

router.get("/:organizationId", verifyToken, async (req, res) => {
  try {
    const org = await Organization.findById(req.params.organizationId)
      .populate("ownerId", "fullname email")
      .lean();

    if (!org) {
      return res.status(404).json({ error: "Organization not found" });
    }

    const membership = await UserOrganization.findOne({
      userId: req.user.userId,
      organizationId: req.params.organizationId,
    }).lean();

    if (!membership) {
      return res.status(403).json({ error: "No access to this organization" });
    }

    const effectiveMembership = await getEffectivePermissionsForMembership({
      userId: req.user.userId,
      organizationId: req.params.organizationId,
    });

    const orgForClient = { ...org };
    if (orgForClient.daraja) {
      const d = orgForClient.daraja;
      const preview = (val) => {
        if (!val || typeof val !== "string") return { set: false, preview: "" };
        return { set: true, preview: `…${val.slice(-4)}` };
      };
      orgForClient.daraja = {
        enabled: d.enabled === true,
        environment: d.environment || "sandbox",
        shortcode: d.shortcode || "",
        transactionType: d.transactionType || "CustomerPayBillOnline",
        mpesaStkEnabled: d.mpesaStkEnabled === true,
        consumerKey: preview(d.consumerKey),
        consumerSecret: preview(d.consumerSecret),
        passkey: preview(d.passkey),
        callbackSecret: preview(d.callbackSecret),
      };
    }

    return res.status(200).json({
      organization: {
        ...orgForClient,
        role: effectiveMembership?.membership?.role || membership.role,
        permissions: effectiveMembership?.permissions || membership.permissions || [],
        locations: effectiveMembership?.membership?.locations || membership.locations || [],
      },
    });
  } catch (error) {
    console.error("Error fetching organization:", error);
    return res.status(500).json({ error: "Failed to fetch organization" });
  }
});

router.put("/:organizationId", verifyToken, async (req, res) => {
  try {
    const { name, slug, settings, website } = req.body;

    const membership = await UserOrganization.findOne({
      userId: req.user.userId,
      organizationId: req.params.organizationId,
    }).lean();

    if (!membership || !["Owner", "Manager"].includes(membership.role)) {
      return res.status(403).json({
        error: "Only Owner or Manager can update organization",
      });
    }

    const org = await Organization.findById(req.params.organizationId);
    if (!org) {
      return res.status(404).json({ error: "Organization not found" });
    }

    if (
      settings &&
      settings.taxMode !== undefined &&
      !VALID_TAX_MODES.includes(settings.taxMode)
    ) {
      return res.status(400).json({
        error: "Invalid taxMode. Allowed values: inclusive, exclusive",
      });
    }

    const updateDoc = {};

    if (name !== undefined) {
      const trimmed = String(name).trim();
      if (!trimmed) {
        return res.status(400).json({ error: "name cannot be empty" });
      }
      updateDoc.name = trimmed;
    }

    if (slug !== undefined) {
      const cleanSlug = String(slug).toLowerCase().trim();
      if (!/^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(cleanSlug)) {
        return res.status(400).json({
          error:
            "slug must be lowercase alphanumeric with hyphens, and cannot start or end with a hyphen",
        });
      }
      const conflict = await Organization.findOne({
        slug: cleanSlug,
        _id: { $ne: org._id },
      })
        .select("_id")
        .lean();
      if (conflict) {
        return res
          .status(409)
          .json({ error: "That slug is already taken by another organization" });
      }
      updateDoc.slug = cleanSlug;
    }

    if (settings !== undefined) {
      updateDoc.settings = {
        ...(org.settings || {}),
        ...settings,
      };
    }

    if (req.body.daraja !== undefined) {
      const incoming = req.body.daraja || {};
      const current = org.daraja || {};
      const nextDaraja = { ...current };

      if (nextDaraja.callbackSecret) {
        let needsReencrypt = false;
        try {
          secretBox.decrypt(nextDaraja.callbackSecret);
        } catch {
          needsReencrypt = true;
        }
        if (needsReencrypt) {
          nextDaraja.callbackSecret = secretBox.encrypt(
            String(nextDaraja.callbackSecret),
          );
        }
      }

      if (incoming.enabled !== undefined) {
        nextDaraja.enabled = incoming.enabled === true;
      }
      if (incoming.environment !== undefined) {
        if (!["sandbox", "production"].includes(incoming.environment)) {
          return res
            .status(400)
            .json({ error: "daraja.environment must be sandbox or production" });
        }
        nextDaraja.environment = incoming.environment;
      }
      if (incoming.shortcode !== undefined) {
        nextDaraja.shortcode = String(incoming.shortcode).trim().slice(0, 20);
      }
      if (incoming.transactionType !== undefined) {
        if (
          !["CustomerPayBillOnline", "CustomerBuyGoodsOnline"].includes(
            incoming.transactionType,
          )
        ) {
          return res.status(400).json({
            error:
              "daraja.transactionType must be CustomerPayBillOnline or CustomerBuyGoodsOnline",
          });
        }
        nextDaraja.transactionType = incoming.transactionType;
      }
      if (incoming.mpesaStkEnabled !== undefined) {
        nextDaraja.mpesaStkEnabled = incoming.mpesaStkEnabled === true;
      }

      const secretFields = ["consumerKey", "consumerSecret", "passkey"];
      for (const field of secretFields) {
        if (incoming[field] === undefined) continue;
        if (incoming[field] === null || incoming[field] === "") {
          nextDaraja[field] = "";
          continue;
        }
        if (typeof incoming[field] !== "string") {
          return res
            .status(400)
            .json({ error: `daraja.${field} must be a string` });
        }
        nextDaraja[field] = secretBox.encrypt(incoming[field]);
      }

      const willBeEnabled = nextDaraja.enabled === true;
      if (willBeEnabled && !nextDaraja.callbackSecret) {
        nextDaraja.callbackSecret = secretBox.encrypt(
          require("crypto").randomBytes(32).toString("hex"),
        );
      }

      updateDoc.daraja = nextDaraja;
    }

    if (website !== undefined) {
      const current = org.website || {};

      const allowed = [
        "subdomain",
        "domain",
        "domainVerified",
        "domainVerification",
        "published",
        "logoUrl",
        "faviconUrl",
        "tagline",
        "primaryColor",
        "accentColor",
        "fontPairing",
        "headerLayout",
        "navigation",
        "footer",
        "homepage",
        "pages",
        "announcement",
        "paymentMethods",
      ];

      const nextWebsite = { ...current };
      for (const key of allowed) {
        if (website[key] !== undefined) {
          nextWebsite[key] = website[key];
        }
      }

      if (website.homepage !== undefined) {
        const sectionsResult = validateHomepageSections(website.homepage?.sections);
        if (!sectionsResult.ok) {
          return res.status(400).json({ error: sectionsResult.error });
        }
        nextWebsite.homepage = { sections: sectionsResult.sections };
      }

      if (website.pages !== undefined) {
        const pagesResult = validateWebsitePages(website.pages);
        if (!pagesResult.ok) {
          return res.status(400).json({ error: pagesResult.error });
        }
        nextWebsite.pages = pagesResult.pages;
      }

      if (website.announcement !== undefined) {
        const raw = website.announcement || {};
        const text =
          typeof raw.text === "string" ? raw.text.slice(0, 200).trim() : "";
        const href =
          typeof raw.href === "string" ? raw.href.slice(0, 300).trim() : "";
        if (href && !/^\/|^https?:\/\//.test(href)) {
          return res.status(400).json({
            error:
              "announcement.href must start with '/' or 'http://' or 'https://'",
          });
        }
        nextWebsite.announcement = {
          text,
          href,
          isActive: raw.isActive !== false,
        };
      }

      const sanitizeLinks = (list, max = 8) => {
        if (!Array.isArray(list)) return [];
        return list
          .slice(0, max)
          .map((item) => ({
            label:
              typeof item?.label === "string"
                ? item.label.trim().slice(0, 40)
                : "",
            href:
              typeof item?.href === "string"
                ? item.href.trim().slice(0, 300)
                : "",
          }))
          .filter(
            (item) =>
              item.label &&
              item.href &&
              /^\/|^https?:\/\//.test(item.href),
          );
      };

      if (website.navigation !== undefined) {
        nextWebsite.navigation = sanitizeLinks(website.navigation, 8);
      }

      if (website.footer !== undefined) {
        const rawFooter = website.footer || {};
        const rawSocials = rawFooter.socials || {};
        const cleanSocial = (val) => {
          const s = typeof val === "string" ? val.trim().slice(0, 300) : "";
          return s && /^https?:\/\//i.test(s) ? s : "";
        };

        nextWebsite.footer = {
          shopLinks:
            rawFooter.shopLinks !== undefined
              ? sanitizeLinks(rawFooter.shopLinks, 8)
              : current.footer?.shopLinks || [],
          infoLinks:
            rawFooter.infoLinks !== undefined
              ? sanitizeLinks(rawFooter.infoLinks, 8)
              : current.footer?.infoLinks || [],
          socials: {
            instagram: cleanSocial(rawSocials.instagram),
            tiktok: cleanSocial(rawSocials.tiktok),
            facebook: cleanSocial(rawSocials.facebook),
            x: cleanSocial(rawSocials.x),
            whatsapp: cleanSocial(rawSocials.whatsapp),
          },
        };
      }

      if (website.paymentMethods !== undefined) {
        if (!Array.isArray(website.paymentMethods)) {
          return res
            .status(400)
            .json({ error: "website.paymentMethods must be an array" });
        }
        if (website.paymentMethods.length > 20) {
          return res
            .status(400)
            .json({ error: "Maximum 20 payment methods" });
        }
        const seen = new Set();
        const cleaned = [];
        let defaultCount = 0;
        for (let i = 0; i < website.paymentMethods.length; i++) {
          const pm = website.paymentMethods[i];
          if (!pm || typeof pm !== "object") {
            return res
              .status(400)
              .json({ error: `paymentMethods[${i}] is not an object` });
          }
          const key =
            typeof pm.key === "string" ? pm.key.toLowerCase().trim() : "";
          if (!/^[a-z][a-z0-9_]{0,39}$/.test(key)) {
            return res.status(400).json({
              error: `paymentMethods[${i}].key must be lowercase alphanumeric with underscores, starting with a letter`,
            });
          }
          if (seen.has(key)) {
            return res
              .status(400)
              .json({ error: `paymentMethods key "${key}" is duplicated` });
          }
          seen.add(key);
          const label =
            typeof pm.label === "string" ? pm.label.trim().slice(0, 40) : "";
          if (!label) {
            return res
              .status(400)
              .json({ error: `paymentMethods[${i}].label is required` });
          }
          const icon =
            typeof pm.icon === "string" ? pm.icon.trim().slice(0, 300) : "";
          const isDefault = pm.isDefault === true;
          if (isDefault) defaultCount += 1;
          cleaned.push({
            key,
            label,
            icon,
            enabled: pm.enabled !== false,
            isDefault,
            custom: pm.custom === true,
          });
        }
        if (defaultCount > 1) {
          return res
            .status(400)
            .json({ error: "Only one payment method can be marked as default" });
        }
        nextWebsite.paymentMethods = cleaned;
      }

      const hexPattern = /^#[0-9a-fA-F]{6}$/;
      if (
        nextWebsite.primaryColor &&
        !hexPattern.test(nextWebsite.primaryColor)
      ) {
        return res.status(400).json({
          error: "primaryColor must be a 6-digit hex color (e.g. #111111)",
        });
      }
      if (
        nextWebsite.accentColor &&
        !hexPattern.test(nextWebsite.accentColor)
      ) {
        return res.status(400).json({
          error: "accentColor must be a 6-digit hex color (e.g. #2563eb)",
        });
      }

      if (
        nextWebsite.headerLayout !== undefined &&
        !["centered", "left"].includes(nextWebsite.headerLayout)
      ) {
        return res.status(400).json({
          error: "headerLayout must be 'centered' or 'left'",
        });
      }

      if (
        nextWebsite.fontPairing !== undefined &&
        !["modern", "editorial", "luxury", "mono"].includes(
          nextWebsite.fontPairing,
        )
      ) {
        return res.status(400).json({
          error:
            "fontPairing must be 'modern', 'editorial', 'luxury', or 'mono'",
        });
      }

      if (nextWebsite.subdomain !== undefined) {
        const clean = String(nextWebsite.subdomain).toLowerCase().trim();
        if (clean && !/^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(clean)) {
          return res.status(400).json({
            error:
              "subdomain must be lowercase alphanumeric with hyphens, and cannot start or end with a hyphen",
          });
        }
        nextWebsite.subdomain = clean;
      }

      if (nextWebsite.domain !== undefined) {
        const clean = String(nextWebsite.domain).toLowerCase().trim();
        if (clean && !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(clean)) {
          return res.status(400).json({
            error: "domain is not a valid hostname",
          });
        }
        nextWebsite.domain = clean;
      }

      updateDoc.website = nextWebsite;
    }

    const updatedOrg = await Organization.findByIdAndUpdate(
      req.params.organizationId,
      updateDoc,
      { new: true, runValidators: true },
    );

    await logTokenEvent(
      req.user.userId,
      req.params.organizationId,
      "org_updated",
      req.ip,
      req.get("user-agent"),
      {
        details: `Organization updated: ${org.name}`,
      },
    );

    return res.status(200).json({
      message: "Organization updated successfully",
      organization: updatedOrg,
    });
  } catch (error) {
    console.error("Error updating organization:", error);
    return res.status(500).json({ error: "Failed to update organization" });
  }
});

router.post("/:organizationId/website/domain", verifyToken, async (req, res) => {
  try {
    const { domain } = req.body || {};

    const membership = await UserOrganization.findOne({
      userId: req.user.userId,
      organizationId: req.params.organizationId,
    }).lean();

    if (!membership || !["Owner", "Manager"].includes(membership.role)) {
      return res.status(403).json({
        error: "Only Owner or Manager can manage domains",
      });
    }

    const clean = String(domain || "").toLowerCase().trim();
    if (!clean) {
      return res.status(400).json({ error: "domain is required" });
    }
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(clean)) {
      return res.status(400).json({ error: "domain is not a valid hostname" });
    }
    if (clean.endsWith("flexisolutions.tech")) {
      return res.status(400).json({
        error:
          "Use the Subdomain field for *.flexisolutions.tech — the custom domain field is for external domains.",
      });
    }
    if (clean.endsWith(".vercel.app")) {
      return res.status(400).json({
        error: "vercel.app hostnames cannot be attached as custom domains.",
      });
    }

    const org = await Organization.findById(req.params.organizationId);
    if (!org) {
      return res.status(404).json({ error: "Organization not found" });
    }

    const conflict = await Organization.findOne({
      "website.domain": clean,
      _id: { $ne: org._id },
    })
      .select("_id name website.subdomain")
      .lean();
    if (conflict) {
      return res.status(409).json({
        error: "That domain is already attached to another organization",
      });
    }

    let vercelState = null;
    let vercelError = null;

    if (vercel.isConfigured()) {
      try {
        vercelState = await vercel.addDomain(clean);
      } catch (err) {
        vercelError = err.message || "Vercel API error";
        console.error("[domains] Vercel addDomain failed:", vercelError);
      }
    } else {
      vercelError =
        "Vercel integration not configured on the server. Set VERCEL_API_TOKEN and STOREFRONT_PROJECT_ID, or configure the domain manually.";
    }

    const current = org.website || {};
    const nextWebsite = { ...current };
    nextWebsite.domain = clean;
    nextWebsite.domainVerified = vercelState?.verified === true;

    if (vercelState) {
      const txt = (vercelState.verification || []).find(
        (v) => v.type === "TXT",
      );
      nextWebsite.domainVerification = {
        txtName: txt?.domain || "",
        txtValue: txt?.value || "",
        cnameTarget: vercelState.cnameTarget || "",
        lastCheckedAt: new Date(),
        error: "",
      };
    } else {
      nextWebsite.domainVerification = {
        txtName: "",
        txtValue: "",
        cnameTarget: "cname.vercel-dns-0.com",
        lastCheckedAt: new Date(),
        error: vercelError || "",
      };
    }

    const updated = await Organization.findByIdAndUpdate(
      req.params.organizationId,
      { website: nextWebsite },
      { new: true, runValidators: true },
    );

    await logTokenEvent(
      req.user.userId,
      req.params.organizationId,
      "domain_added",
      req.ip,
      req.get("user-agent"),
      { details: `Added domain ${clean}${vercelError ? " (manual fallback)" : ""}` },
    );

    return res.status(200).json({
      message: vercelError
        ? "Domain saved. Configure DNS manually — automatic verification is unavailable."
        : "Domain added. Configure DNS to complete verification.",
      organization: updated,
      vercelError,
    });
  } catch (error) {
    console.error("Error adding domain:", error);
    return res.status(500).json({ error: "Failed to add domain" });
  }
});

router.get(
  "/:organizationId/website/domain/status",
  verifyToken,
  async (req, res) => {
    try {
      const membership = await UserOrganization.findOne({
        userId: req.user.userId,
        organizationId: req.params.organizationId,
      }).lean();
      if (!membership) {
        return res.status(403).json({ error: "No access to this organization" });
      }

      const org = await Organization.findById(req.params.organizationId);
      if (!org) {
        return res.status(404).json({ error: "Organization not found" });
      }

      const domain = org.website?.domain;
      if (!domain) {
        return res.status(400).json({ error: "No custom domain set" });
      }

      if (!vercel.isConfigured()) {
        return res.status(200).json({
          verified: false,
          error: "Vercel integration not configured on the server.",
          domainVerification: org.website?.domainVerification || null,
        });
      }

      let state;
      try {
        state = await vercel.verifyDomain(domain);
      } catch (err) {
        return res.status(502).json({
          error: err.message || "Failed to check domain status with Vercel",
        });
      }

      const current = org.website || {};
      const nextWebsite = { ...current };
      nextWebsite.domainVerified = state.verified === true;
      const txt = (state.verification || []).find((v) => v.type === "TXT");
      nextWebsite.domainVerification = {
        txtName: txt?.domain || current.domainVerification?.txtName || "",
        txtValue: txt?.value || current.domainVerification?.txtValue || "",
        cnameTarget:
          state.cnameTarget ||
          current.domainVerification?.cnameTarget ||
          "cname.vercel-dns-0.com",
        lastCheckedAt: new Date(),
        error: state.error || "",
      };

      await Organization.findByIdAndUpdate(
        req.params.organizationId,
        { website: nextWebsite },
        { runValidators: true },
      );

      return res.status(200).json({
        verified: state.verified === true,
        domainVerification: nextWebsite.domainVerification,
      });
    } catch (error) {
      console.error("Error checking domain status:", error);
      return res.status(500).json({ error: "Failed to check domain status" });
    }
  },
);

router.delete(
  "/:organizationId/website/domain",
  verifyToken,
  async (req, res) => {
    try {
      const membership = await UserOrganization.findOne({
        userId: req.user.userId,
        organizationId: req.params.organizationId,
      }).lean();
      if (!membership || !["Owner", "Manager"].includes(membership.role)) {
        return res
          .status(403)
          .json({ error: "Only Owner or Manager can remove domains" });
      }

      const org = await Organization.findById(req.params.organizationId);
      if (!org) {
        return res.status(404).json({ error: "Organization not found" });
      }

      const domain = org.website?.domain;
      if (!domain) {
        return res.status(400).json({ error: "No custom domain to remove" });
      }

      let vercelError = null;
      if (vercel.isConfigured()) {
        try {
          await vercel.removeDomain(domain);
        } catch (err) {
          vercelError = err.message || "Vercel API error";
          console.error("[domains] Vercel removeDomain failed:", vercelError);
        }
      }

      const current = org.website || {};
      const nextWebsite = {
        ...current,
        domain: "",
        domainVerified: false,
        domainVerification: {
          txtName: "",
          txtValue: "",
          cnameTarget: "",
          lastCheckedAt: null,
          error: "",
        },
      };

      const updated = await Organization.findByIdAndUpdate(
        req.params.organizationId,
        { website: nextWebsite },
        { new: true, runValidators: true },
      );

      await logTokenEvent(
        req.user.userId,
        req.params.organizationId,
        "domain_removed",
        req.ip,
        req.get("user-agent"),
        { details: `Removed domain ${domain}` },
      );

      return res.status(200).json({
        message: vercelError
          ? "Domain removed locally, but Vercel API call failed. Remove it from the Vercel dashboard manually."
          : "Domain removed.",
        organization: updated,
        vercelError,
      });
    } catch (error) {
      console.error("Error removing domain:", error);
      return res.status(500).json({ error: "Failed to remove domain" });
    }
  },
);

router.post("/:organizationId/invite", verifyToken, async (req, res) => {
  try {
    const { email, role = "Employee", locations = [] } = req.body;

    if (!email) {
      return res.status(400).json({ error: "Email is required" });
    }

    const membership = await UserOrganization.findOne({
      userId: req.user.userId,
      organizationId: req.params.organizationId,
    }).lean();

    const hasPermission = membership && 
      (["Owner", "Manager"].includes(membership.role) || 
       membership.permissions?.includes(PERMISSIONS.MANAGE_USERS));

    if (!hasPermission) {
      return res.status(403).json({
        error: "You don't have permission to invite users",
      });
    }

    const org = await Organization.findById(req.params.organizationId);
    if (!org) {
      return res.status(404).json({ error: "Organization not found" });
    }

    if (locations.length > 0) {
      const Location = require("../models/Location");
      const validLocations = await Location.countDocuments({
        _id: { $in: locations },
        organizationId: req.params.organizationId,
      });

      if (validLocations !== locations.length) {
        return res
          .status(400)
          .json({ error: "One or more location IDs are invalid" });
      }
    }

    const existingUser = await User.findOne({ email: email.toLowerCase() });
    if (existingUser) {
      const existingMembership = await UserOrganization.findOne({
        userId: existingUser._id,
        organizationId: req.params.organizationId,
      });

      if (existingMembership) {
        return res.status(409).json({
          error: "User is already a member of this organization",
        });
      }
    }

    const existingInvite = await Invitation.findOne({
      email: email.toLowerCase(),
      organizationId: req.params.organizationId,
      status: "pending",
      expiresAt: { $gt: new Date() },
    });

    if (existingInvite) {
      return res.status(409).json({
        error: "An invitation is already pending for this email",
      });
    }

    const token = crypto.randomBytes(32).toString("hex");
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 7);

    const permissions = await getMembershipPermissionsForRole(role);

    const invitation = new Invitation({
      organizationId: req.params.organizationId,
      email: email.toLowerCase(),
      role,
      permissions,
      locations,
      invitedBy: req.user.userId,
      token,
      expiresAt,
    });

    await invitation.save();

    const inviter = await User.findById(req.user.userId).lean();
    const invitationUrl = `${process.env.CLIENT_URL}/auth/accept-invitation?token=${encodeURIComponent(token)}`;

    await logTokenEvent(
      req.user.userId,
      req.params.organizationId,
      "user_invited",
      req.ip,
      req.get("user-agent"),
      {
        details: `Invited ${email} to organization`,
      },
    );

    return res.status(201).json({
      message: "Invitation sent successfully",
      invitation: {
        _id: invitation._id,
        email: invitation.email,
        role: invitation.role,
        status: invitation.status,
        expiresAt: invitation.expiresAt,
      },
    });
  } catch (error) {
    console.error("Error inviting user:", error);
    return res.status(500).json({ error: "Failed to send invitation" });
  }
});

router.get("/:organizationId/invitations", verifyToken, async (req, res) => {
  try {
    const { status } = req.query;

    const membership = await UserOrganization.findOne({
      userId: req.user.userId,
      organizationId: req.params.organizationId,
    }).lean();

    const hasPermission = membership && 
      (["Owner", "Manager"].includes(membership.role) || 
       membership.permissions?.includes(PERMISSIONS.MANAGE_USERS));

    if (!hasPermission) {
      return res.status(403).json({
        error: "You don't have permission to view invitations",
      });
    }

    const query = { organizationId: req.params.organizationId };

    if (status && status !== "all") {
      if (status === "expired") {
        query.status = "pending";
        query.expiresAt = { $lt: new Date() };
      } else {
        query.status = status;
      }
    }

    const invitations = await Invitation.find(query)
      .populate("invitedBy", "fullname email")
      .sort({ createdAt: -1 })
      .lean();

    return res.status(200).json({
      invitations,
    });
  } catch (error) {
    console.error("Error fetching invitations:", error);
    return res.status(500).json({ error: "Failed to fetch invitations" });
  }
});

router.delete(
  "/:organizationId/invitations/:invitationId",
  verifyToken,
  async (req, res) => {
    try {
      const mongoose = require("mongoose");

      if (!mongoose.isValidObjectId(req.params.invitationId)) {
        return res.status(400).json({ error: "Invalid invitation ID" });
      }

      const membership = await UserOrganization.findOne({
        userId: req.user.userId,
        organizationId: req.params.organizationId,
      }).lean();

      const hasPermission = membership && 
        (["Owner", "Manager"].includes(membership.role) || 
         membership.permissions?.includes(PERMISSIONS.MANAGE_USERS));

      if (!hasPermission) {
        return res.status(403).json({
          error: "You don't have permission to revoke invitations",
        });
      }

      const invitation = await Invitation.findOne({
        _id: req.params.invitationId,
        organizationId: req.params.organizationId,
      });

      if (!invitation) {
        return res.status(404).json({ error: "Invitation not found" });
      }

      if (invitation.status !== "pending") {
        return res.status(400).json({
          error: `Cannot revoke ${invitation.status} invitation`,
        });
      }

      invitation.status = "revoked";
      await invitation.save();

      await logTokenEvent(
        req.user.userId,
        req.params.organizationId,
        "invitation_revoked",
        req.ip,
        req.get("user-agent"),
        {
          details: `Revoked invitation for ${invitation.email} with role ${invitation.role}`,
        },
      );

      return res.status(200).json({
        message: "Invitation revoked successfully",
        invitation,
      });
    } catch (error) {
      console.error("Error revoking invitation:", error);
      return res.status(500).json({ error: "Failed to revoke invitation" });
    }
  },
);

router.post(
  "/:organizationId/invitations/:invitationId/resend",
  verifyToken,
  async (req, res) => {
    try {
      const mongoose = require("mongoose");

      if (!mongoose.isValidObjectId(req.params.invitationId)) {
        return res.status(400).json({ error: "Invalid invitation ID" });
      }

      const membership = await UserOrganization.findOne({
        userId: req.user.userId,
        organizationId: req.params.organizationId,
      }).lean();

      const hasPermission = membership && 
        (["Owner", "Manager"].includes(membership.role) || 
         membership.permissions?.includes(PERMISSIONS.MANAGE_USERS));

      if (!hasPermission) {
        return res.status(403).json({
          error: "You don't have permission to resend invitations",
        });
      }

      const invitation = await Invitation.findOne({
        _id: req.params.invitationId,
        organizationId: req.params.organizationId,
      });

      if (!invitation) {
        return res.status(404).json({ error: "Invitation not found" });
      }

      if (invitation.status !== "pending") {
        return res.status(400).json({
          error: `Cannot resend ${invitation.status} invitation`,
        });
      }

      const newExpiresAt = new Date();
      newExpiresAt.setDate(newExpiresAt.getDate() + 7);
      invitation.expiresAt = newExpiresAt;
      await invitation.save();

      const org = await Organization.findById(req.params.organizationId);
      const inviter = await User.findById(invitation.invitedBy).lean();

      const invitationUrl = `${process.env.CLIENT_URL}/auth/accept-invitation?token=${encodeURIComponent(invitation.token)}`;
      await sendOrganizationInvitation(
        invitation.email,
        inviter?.fullname || "Team member",
        org.name,
        invitation.role,
        invitationUrl,
      );

      await logTokenEvent(
        req.user.userId,
        req.params.organizationId,
        "invitation_resent",
        req.ip,
        req.get("user-agent"),
        {
          details: `Resent invitation to ${invitation.email}`,
        },
      );

      return res.status(200).json({
        message: "Invitation resent successfully",
        invitation,
      });
    } catch (error) {
      console.error("Error resending invitation:", error);
      return res.status(500).json({ error: "Failed to resend invitation" });
    }
  },
);

router.get("/:organizationId/members", verifyToken, async (req, res) => {
  try {
    const membership = await UserOrganization.findOne({
      userId: req.user.userId,
      organizationId: req.params.organizationId,
    }).lean();

    if (!membership) {
      return res.status(403).json({ error: "No access to this organization" });
    }

    const members = await UserOrganization.find({
      organizationId: req.params.organizationId,
      status: "active",
    })
      .populate("userId", "fullname email")
      .lean();

    const cleanedMembers = members
      .filter((m) => m.userId)
      .map((m) => ({
        userId: m.userId._id,
        fullname: m.userId.fullname,
        email: m.userId.email,
        role: m.role,
        joinedAt: m.joinedAt,
      }));

    return res.status(200).json({
      members: cleanedMembers,
    });
  } catch (error) {
    console.error("Error fetching members:", error);
    return res.status(500).json({ error: "Failed to fetch members" });
  }
});

router.delete(
  "/:organizationId/members/:userId",
  verifyToken,
  async (req, res) => {
    try {
      const membership = await UserOrganization.findOne({
        userId: req.user.userId,
        organizationId: req.params.organizationId,
      }).lean();

      if (!membership || !["Owner", "Manager"].includes(membership.role)) {
        return res.status(403).json({
          error: "Only Owner or Manager can remove members",
        });
      }

      const targetMembership = await UserOrganization.findOne({
        userId: req.params.userId,
        organizationId: req.params.organizationId,
      });

      if (targetMembership.role === "Owner") {
        return res.status(400).json({
          error: "Cannot remove organization owner",
        });
      }

      await UserOrganization.updateOne(
        {
          userId: req.params.userId,
          organizationId: req.params.organizationId,
        },
        { status: "inactive" },
      );

      await logTokenEvent(
        req.user.userId,
        req.params.organizationId,
        "member_removed",
        req.ip,
        req.get("user-agent"),
        {
          details: `Removed user from organization`,
        },
      );

      return res.status(200).json({
        message: "Member removed successfully",
      });
    } catch (error) {
      console.error("Error removing member:", error);
      return res.status(500).json({ error: "Failed to remove member" });
    }
  },
);

router.put(
  "/:organizationId/members/:userId/locations",
  verifyToken,
  async (req, res) => {
    try {
      const { locations = [] } = req.body;

      const membership = await UserOrganization.findOne({
        userId: req.user.userId,
        organizationId: req.params.organizationId,
      }).lean();

      if (!membership || !["Owner", "Manager"].includes(membership.role)) {
        return res.status(403).json({
          error: "Only Owner or Manager can assign locations",
        });
      }

      if (locations.length > 0) {
        const Location = require("../models/Location");
        const validLocations = await Location.countDocuments({
          _id: { $in: locations },
          organizationId: req.params.organizationId,
        });

        if (validLocations !== locations.length) {
          return res
            .status(400)
            .json({ error: "One or more location IDs are invalid" });
        }
      }

      const targetMembership = await UserOrganization.findOneAndUpdate(
        {
          userId: req.params.userId,
          organizationId: req.params.organizationId,
        },
        { locations },
        { new: true },
      );

      if (!targetMembership) {
        return res.status(404).json({ error: "Member not found" });
      }

      await logTokenEvent(
        req.user.userId,
        req.params.organizationId,
        "member_locations_updated",
        req.ip,
        req.get("user-agent"),
        {
          details: `Updated location assignments for user ${req.params.userId}`,
        },
      );

      return res.status(200).json({
        message: "Locations updated successfully",
        locations: targetMembership.locations,
      });
    } catch (error) {
      console.error("Error updating locations:", error);
      return res.status(500).json({ error: "Failed to update locations" });
    }
  },
);

router.get(
  "/:organizationId/daraja/callback-url",
  verifyToken,
  async (req, res) => {
    try {
      const membership = await UserOrganization.findOne({
        userId: req.user.userId,
        organizationId: req.params.organizationId,
      }).lean();
      if (!membership || !["Owner", "Manager"].includes(membership.role)) {
        return res.status(403).json({
          error: "Only Owner or Manager can view Daraja callback URL",
        });
      }

      const org = await Organization.findById(req.params.organizationId)
        .select("daraja.callbackSecret")
        .lean();

      if (!org?.daraja?.callbackSecret) {
        return res.status(404).json({
          error: "No callback secret set. Enable Daraja first.",
        });
      }

      let secret;
      try {
        secret = secretBox.decrypt(org.daraja.callbackSecret);
      } catch (e) {
        return res.status(500).json({
          error: "Failed to decrypt callback secret. Re-enable Daraja.",
        });
      }

      const apiUrl = process.env.PUBLIC_API_URL || "";
      const url = apiUrl
        ? `${apiUrl}/storefront/mpesa/callback?key=${encodeURIComponent(secret)}`
        : "";

      return res.status(200).json({ url, hasApiUrl: Boolean(apiUrl) });
    } catch (error) {
      console.error("Get Daraja callback URL error:", error);
      return res.status(500).json({ error: "Failed to generate callback URL" });
    }
  },
);

module.exports = router;
