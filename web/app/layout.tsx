import "./styles.css";

export const metadata = {
  title: "CinemaSeat",
  description: "Concurrent-safe movie ticket booking",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}

