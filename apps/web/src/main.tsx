import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { AppRoot } from '@tripatlas/ui';

import { createWebServices } from './services.js';
import './styles.css';

const services = createWebServices();
const container = document.getElementById('root');
if (!container) throw new Error('缺少 #root 挂载点');

createRoot(container).render(
  <StrictMode>
    <AppRoot services={services} title="TriAtlas Web 骨架" />
  </StrictMode>,
);
