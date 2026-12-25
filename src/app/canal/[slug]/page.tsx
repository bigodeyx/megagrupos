import { communityMetadata, communityParams, CommunityView } from "@/components/community-page";

type Props = { params: Promise<{ slug: string }> };

export const dynamicParams = false;
export const generateStaticParams = () => communityParams("channel");

export async function generateMetadata({ params }: Props) {
  return communityMetadata("channel", (await params).slug);
}

export default async function Page({ params }: Props) {
  return <CommunityView type="channel" slug={(await params).slug} />;
}
