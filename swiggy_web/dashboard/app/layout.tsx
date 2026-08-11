import type { Metadata } from 'next';
import Link from 'next/link';
import './globals.css';

export const metadata: Metadata = {
  title: 'orderBot',
  description: 'Order food on Swiggy and Zomato from a linked account',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header className="top">
          <div className="inner">
            <Link href="/" className="brand">
              orderBot
            </Link>
            <span className="spacer" />
            <Link href="/order/new" className="small muted">
              New order
            </Link>
          </div>
        </header>
        <main className="shell">{children}</main>
      </body>
    </html>
  );
}
