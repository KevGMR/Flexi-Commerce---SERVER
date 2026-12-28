const mongoose = require("mongoose");
const { Schema } = mongoose;
const { paymentMethodSchema, defaultOrgPaymentMethods } = require("./PaymentMethod");

const pageDocSchema = new Schema(
  {
    _id: false,
    title: { type: String, trim: true, default: "" },
    seoDescription: { type: String, trim: true, default: "" },
    doc: { type: Schema.Types.Mixed, default: () => ({ type: "doc", content: [] }) },
    updatedAt: { type: Date, default: null },
  },
  { _id: false }
);

const organizationSchema = new Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
    },
    slug: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
    },
    ownerId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    status: {
      type: String,
      default: "active",
      enum: ["active", "suspended", "deleted"],
    },
    // E-commerce settings
    settings: {
      timezone: { type: String, default: "UTC" },
      currency: { type: String, default: "KES" },
      language: { type: String, default: "en" },
      taxRate: { type: Number, default: 0 },
      taxMode: {
        type: String,
        enum: ["inclusive", "exclusive"],
        default: "inclusive",
      },
    },

    // Website / storefront
    website: {
      domain: { type: String, lowercase: true, trim: true },
      subdomain: { type: String, lowercase: true, trim: true },
      domainVerified: { type: Boolean, default: false },
      domainVerification: {
        txtName: { type: String, default: "" },
        txtValue: { type: String, default: "" },
        cnameTarget: { type: String, default: "" },
        lastCheckedAt: { type: Date, default: null },
        error: { type: String, default: "" },
      },
      published: { type: Boolean, default: false },
      logoUrl: String,
      faviconUrl: String,
      tagline: String,
      primaryColor: { type: String, default: "#111111" },
      accentColor: { type: String, default: "#2563eb" },
      fontPairing: {
        type: String,
        enum: ["modern", "editorial", "luxury", "mono"],
        default: "modern",
      },
      headerLayout: {
        type: String,
        enum: ["centered", "left"],
        default: "left",
      },
      navigation: {
        type: [
          {
            _id: false,
            label: { type: String, trim: true },
            href: { type: String, trim: true },
          },
        ],
        default: [
          { label: "Shop", href: "/products" },
          { label: "Collections", href: "/collections" },
        ],
      },
      footer: {
        shopLinks: {
          type: [
            {
              _id: false,
              label: { type: String, trim: true },
              href: { type: String, trim: true },
            },
          ],
          default: [
            { label: "Shop", href: "/products" },
            { label: "Collections", href: "/collections" },
            { label: "Cart", href: "/cart" },
          ],
        },
        infoLinks: {
          type: [
            {
              _id: false,
              label: { type: String, trim: true },
              href: { type: String, trim: true },
            },
          ],
          default: [
            { label: "About", href: "/about" },
            { label: "Contact", href: "/contact" },
            { label: "Shipping", href: "/shipping" },
            { label: "Returns", href: "/returns" },
            { label: "Privacy", href: "/privacy" },
          ],
        },
        socials: {
          instagram: { type: String, trim: true, default: "" },
          tiktok: { type: String, trim: true, default: "" },
          facebook: { type: String, trim: true, default: "" },
          x: { type: String, trim: true, default: "" },
          whatsapp: { type: String, trim: true, default: "" },
        },
      },

      // Site-wide announcement bar (renders above the header on every page)
      announcement: {
        text: { type: String, default: "" },
        href: { type: String, default: "" },
        isActive: { type: Boolean, default: true },
      },

      paymentMethods: {
        type: [paymentMethodSchema],
        default: defaultOrgPaymentMethods,
      },

      // Homepage builder
      homepage: {
        sections: {
          type: [
            {
              _id: false,
              id: { type: String, required: true },
              visible: { type: Boolean, default: true },
              type: {
                type: String,
                required: true,
                enum: [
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
                ],
              },
              config: { type: mongoose.Schema.Types.Mixed, default: {} },
            },
          ],
          default: [],
        },
      },

      // CMS static pages (Tiptap JSON docs)
      pages: {
        about: { type: pageDocSchema, default: () => ({}) },
        contact: { type: pageDocSchema, default: () => ({}) },
        shipping: { type: pageDocSchema, default: () => ({}) },
        returns: { type: pageDocSchema, default: () => ({}) },
        privacy: { type: pageDocSchema, default: () => ({}) },
      },
    },

    // M-Pesa Daraja integration (per-org credentials)
    daraja: {
      enabled: { type: Boolean, default: false },
      environment: {
        type: String,
        enum: ["sandbox", "production"],
        default: "sandbox",
      },
      consumerKey: String,
      consumerSecret: String,
      shortcode: String,
      passkey: String,
      transactionType: {
        type: String,
        enum: ["CustomerPayBillOnline", "CustomerBuyGoodsOnline"],
        default: "CustomerPayBillOnline",
      },
      callbackSecret: String,
      mpesaStkEnabled: { type: Boolean, default: false },
    },

    // Billing/plan
    plan: {
      type: String,
      default: "free",
      enum: ["free", "starter", "professional", "enterprise"],
    },
    subscriptionStatus: {
      type: String,
      default: "active",
      enum: ["active", "trial", "paused", "cancelled"],
    },
    subscriptionExpiry: Date,
    // Locations (warehouses, retail stores, etc.)
    locations: [
      {
        name: { type: String, required: true },
        locationType: {
          type: String,
          enum: ["warehouse", "retail", "fulfillment"],
          default: "warehouse",
        },
        address: {
          street: String,
          city: String,
          state: String,
          postalCode: String,
          country: String,
        },
        phone: String,
        email: String,
        taxRate: Number,
        taxMode: {
          type: String,
          enum: ["inclusive", "exclusive"],
        },
        taxId: String,
        currency: { type: String, default: "USD" },
        isDefault: { type: Boolean, default: false },
        status: {
          type: String,
          enum: ["active", "inactive"],
          default: "active",
        },
        createdAt: { type: Date, default: Date.now },
      },
    ],
    // Global metafield definitions (can be overridden per location)
    metafieldDefinitions: [
      {
        key: String,
        namespace: { type: String, default: "custom" },
        options: [String],
      },
    ],
  },
  { timestamps: true }
);

organizationSchema.index({ slug: 1 }, { unique: true });
organizationSchema.index({ ownerId: 1 });
organizationSchema.index({ status: 1 });
organizationSchema.index({ "daraja.enabled": 1 });

module.exports = mongoose.model("Organization", organizationSchema);