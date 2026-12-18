import type { Metadata } from 'next';
import '@xyflow/react/dist/style.css';
import './globals.css';
import './tail.css';

export const metadata: Metadata = {
  title: 'infra-toybox · system architecture simulator',
  description: 'Drag gateways, load balancers, services, databases, Docker and Kubernetes onto a canvas and watch requests flow. See what breaks first and how much traffic it takes.',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
