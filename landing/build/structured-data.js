import { absoluteUrl, locales, site } from "../site.config.js";
import { principles, quickstartSteps, steps } from "../src/content.js";
import { formatText, lookup } from "./i18n.js";

function organizationNodes() {
  const logo = {
    "@type": "ImageObject",
    url: absoluteUrl(site.logo),
    width: 512,
    height: 512,
  };
  const parent = {
    "@type": "Organization",
    "@id": `${site.url}/#parent`,
    name: site.publisher,
  };
  const organization = {
    "@type": "Organization",
    "@id": `${site.url}/#organization`,
    name: site.organization.name,
    url: site.organization.url,
    sameAs: site.organization.sameAs,
    logo,
    parentOrganization: { "@id": parent["@id"] },
  };
  return { parent, organization, logo };
}

/** JSON-LD graph mirroring visible page content only. */
export function structuredData({ catalog, locale, canonical }) {
  const text = (key) => formatText(lookup(catalog, key));
  const { parent, organization, logo } = organizationNodes();
  const ogImage = {
    "@type": "ImageObject",
    url: absoluteUrl("/og-image.png"),
    width: 1200,
    height: 630,
  };

  const author = {
    "@type": "Person",
    "@id": `${site.url}/#author`,
    name: site.author.name,
    url: site.author.url,
    sameAs: [site.author.url],
  };

  const featureList = [
    ...steps.map((step) => text(`how.steps.${step.id}.title`)),
    ...principles.map((item) => text(`principles.items.${item.id}.title`)),
  ];

  const software = {
    "@type": ["SoftwareApplication", "SoftwareSourceCode"],
    "@id": `${site.url}/#software`,
    name: site.name,
    alternateName: ["simt", "SIMT dev", "simt-dev CLI"],
    softwareVersion: site.version,
    url: site.url,
    downloadUrl: site.links.releases,
    installUrl: site.links.npm,
    codeRepository: site.links.github,
    releaseNotes: site.links.changelog,
    softwareHelp: site.links.commands,
    description: text("footer.tagline"),
    applicationCategory: "DeveloperApplication",
    applicationSubCategory: "AI Coding Agent Toolchain",
    operatingSystem: "macOS, Linux, Windows (WSL2)",
    runtimePlatform: "Node.js >= 24.0.0",
    programmingLanguage: ["JavaScript", "Node.js", "Python"],
    license: "https://www.apache.org/licenses/LICENSE-2.0",
    isAccessibleForFree: true,
    offers: {
      "@type": "Offer",
      price: "0",
      priceCurrency: "USD",
    },
    logo,
    image: ogImage,
    screenshot: ogImage.url,
    keywords: text("meta.keywords"),
    sameAs: site.sameAs,
    featureList,
    publisher: { "@id": organization["@id"] },
    creator: { "@id": author["@id"] },
  };

  const website = {
    "@type": "WebSite",
    "@id": `${site.url}/#website`,
    url: absoluteUrl("/"),
    name: site.name,
    alternateName: site.displayName,
    inLanguage: locales.map((entry) => entry.hreflang),
    publisher: { "@id": organization["@id"] },
  };

  const breadcrumb = {
    "@type": "BreadcrumbList",
    "@id": `${canonical}#breadcrumb`,
    itemListElement: [
      {
        "@type": "ListItem",
        position: 1,
        name: site.name,
        item: canonical,
      },
    ],
  };

  const page = {
    "@type": "WebPage",
    "@id": `${canonical}#page`,
    url: canonical,
    name: text("meta.title"),
    description: text("meta.description"),
    inLanguage: locale.hreflang,
    datePublished: site.published,
    dateModified: site.lastModified,
    isPartOf: { "@id": website["@id"] },
    about: { "@id": software["@id"] },
    breadcrumb: { "@id": breadcrumb["@id"] },
    primaryImageOfPage: ogImage,
    significantLink: [
      site.links.github,
      site.links.npm,
      site.links.pypi,
      site.links.commands,
    ],
    speakable: {
      "@type": "SpeakableSpecification",
      cssSelector: [".hero__title", ".hero__lede", ".faq-item__a"],
    },
  };

  const quickstart = {
    "@type": "HowTo",
    "@id": `${canonical}#quickstart`,
    name: text("install.quickstartTitle"),
    description: text("install.lede"),
    inLanguage: locale.hreflang,
    step: quickstartSteps.map((step, index) => ({
      "@type": "HowToStep",
      position: index + 1,
      name: text(`install.quickstart.${step.key}`),
      text: `${text(`install.quickstart.${step.key}`)}: ${step.cmd}`,
      itemListElement: [
        {
          "@type": "HowToDirection",
          text: step.cmd,
        },
      ],
    })),
  };

  const faq = {
    "@type": "FAQPage",
    "@id": `${canonical}#faq`,
    inLanguage: locale.hreflang,
    mainEntity: lookup(catalog, "faq.items").map(({ q, a }) => ({
      "@type": "Question",
      name: formatText(q),
      acceptedAnswer: { "@type": "Answer", text: formatText(a) },
    })),
  };

  return {
    "@context": "https://schema.org",
    "@graph": [
      parent,
      organization,
      author,
      software,
      website,
      breadcrumb,
      page,
      quickstart,
      faq,
    ],
  };
}
