import { DocumentContent, description, title, updated } from '../../content/privacy';
import { LegalDocument } from '../legal-document';
import { pageMetadata } from '../metadata';

export const metadata = pageMetadata('/privacy', title + ' | Mira', description);

export default function Page() {
  return (
    <LegalDocument title={title} updated={updated}>
      <DocumentContent />
    </LegalDocument>
  );
}
