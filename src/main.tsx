import { createRoot } from 'react-dom/client';
import { ClerkProvider } from '@clerk/react';
import App from './App.tsx';
import { CLERK_PUBLISHABLE_KEY, isClerkConfigured } from './lib/clerk';
import './index.css';

createRoot(document.getElementById('root')!).render(
  isClerkConfigured ? (
    <ClerkProvider publishableKey={CLERK_PUBLISHABLE_KEY}>
      <App />
    </ClerkProvider>
  ) : (
    <App />
  )
);
