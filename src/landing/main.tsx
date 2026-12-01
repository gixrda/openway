import 'leaflet/dist/leaflet.css';
import '../fonts/fonts.css';
import '../markers.css';
import './landing.css';
import { domAnimation, LazyMotion } from 'motion/react';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Landing } from './Landing.tsx';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <LazyMotion features={domAnimation}>
      <Landing />
    </LazyMotion>
  </StrictMode>,
);
