import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import { LayoutProvider } from './components/layout/Workspace';

function mount() {
  const rootEl = document.getElementById('root');
  if (rootEl) {
    ReactDOM.createRoot(rootEl).render(
      <React.StrictMode>
        <LayoutProvider><App /></LayoutProvider>
      </React.StrictMode>
    );
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', mount);
} else {
  mount();
}

