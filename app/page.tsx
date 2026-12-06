import { ChatApp } from "@/components/chat-app";
import { getDatasetConfig } from "@/lib/dataset";

export default function Home() {
  // Read once so the coverage banner is correct on first paint. The chat
  // endpoint sends the same values in its first stream event and the page
  // updates itself from that.
  const dataset = getDatasetConfig(process.env);

  return <ChatApp dataset={dataset} />;
}
