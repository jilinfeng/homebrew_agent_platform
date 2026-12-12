import "./workbench.css";
import "./capabilities.css";
import "./projects.css";
import { brandName, defaultLocale } from "./i18n.js";

export const metadata = {
  title: brandName,
};

export default function RootLayout({ children }) {
  return (
    <html lang={defaultLocale}>
      <body>{children}</body>
    </html>
  );
}
