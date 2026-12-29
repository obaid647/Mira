import { HomeContent, description } from '../content/home';
import { pageMetadata } from './metadata';

export const metadata = pageMetadata('/', 'Mira | ' + description, description);

export default function Home() {
  return <HomeContent />;
}
