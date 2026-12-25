import { Breadcrumbs } from "@/components/breadcrumbs";
import { CategoryGrid } from "@/components/category-grid";
import { Container, PageHeader } from "@/components/page-header";
import { getCatalog } from "@/lib/catalog";
import { pageMetadata } from "@/lib/seo";

const description =
  "Navegue pelas categorias de grupos e canais do Telegram no MegaGrupos e encontre comunidades sobre o que interessa a você.";

export const metadata = pageMetadata({
  title: "Categorias de grupos e canais do Telegram",
  description,
  path: "/categorias",
});

export default async function Page() {
  return (
    <>
      <PageHeader>
        <Breadcrumbs trail={[{ name: "Categorias", path: "/categorias" }]} />
        <h1 className="text-ink text-3xl font-extrabold tracking-tight sm:text-4xl">Categorias</h1>
        <p className="text-muted max-w-2xl leading-relaxed">{description}</p>
      </PageHeader>
      <Container>
        <CategoryGrid categories={await getCatalog().categories()} heading="h2" />
      </Container>
    </>
  );
}
