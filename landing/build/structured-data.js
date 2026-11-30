import { absoluteUrl, site } from "../site.config.js";
import { formatText, lookup } from "./i18n.js";

function organizationNodes() {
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
    parentOrganization: { "@id": parent["@id"] },
  };
  return { parent, organization };
}

/** JSON-LD graph mirroring visible page content only. */
export function structuredData({ catalog, locale, canonical }) {
  const text = (key) => formatText(lookup(catalog, key));
  const { parent, organization } = organizationNodes();
  const author = {
    "@type": "Person",
    "@id": `${site.url}/#author`,
    name: site.author.name,
    url: site.author.url,
  };
  const software = {
    "@type": "SoftwareApplication",
    "@id": `${site.url}/#software`,
    name: site.name,
    url: site.url,
    downloadUrl: site.links.releases,
    codeRepository: site.links.github,
    description: text("footer.tagline"),
    applicationCategory: "DeveloperApplication",
    operatingSystem: "macOS, Linux, Windows (WSL2)",
    license: "https://www.apache.org/licenses/LICENSE-2.0",
    offers: {
      "@type": "Offer",
      price: "0",
      priceCurrency: "USD",
    },
    publisher: { "@id": organization["@id"] },
    creator: { "@id": author["@id"] },
  };
  const website = {
    "@type": "WebSite",
    "@id": `${site.url}/#website`,
    url: absoluteUrl("/"),
    name: site.name,
    publisher: { "@id": organization["@id"] },
  };
  const page = {
    "@type": "WebPage",
    "@id": `${canonical}#page`,
    url: canonical,
    name: text("meta.title"),
    description: text("meta.description"),
    inLanguage: locale.hreflang,
    isPartOf: { "@id": website["@id"] },
    about: { "@id": software["@id"] },
    primaryImageOfPage: absoluteUrl("/og-image.png"),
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
    "@graph": [parent, organization, author, software, website, page, faq],
  };
}
