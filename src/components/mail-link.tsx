import { siteConfig } from "@/lib/site";

export function MailLink({ subject }: { subject?: string }) {
  const query = subject ? `?subject=${encodeURIComponent(subject)}` : "";
  return <a href={`mailto:${siteConfig.email}${query}`}>{siteConfig.email}</a>;
}
