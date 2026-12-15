import type { ReactNode } from 'react';

export const metadata = { title: 'ReserveOS' };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body style={{ fontFamily: 'system-ui, sans-serif', margin: 0, background: '#f6f7f9' }}>
        <main style={{ maxWidth: 820, margin: '0 auto', padding: 16 }}>{children}</main>
      </body>
    </html>
  );
}
