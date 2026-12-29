import { DocumentContent, description, title, updated } from '../../content/terms';
import { LegalDocument } from '../legal-document';
import { pageMetadata } from '../metadata';

export const metadata = pageMetadata('/terms', title + ' | Mira', description);

export default function Page() {
  return (
    <LegalDocument title={title} updated={updated}>
      <DocumentContent />
    </LegalDocument>
  );
}
