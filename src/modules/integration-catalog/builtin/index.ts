/**
 * Plantillas incluidas: integraciones listas que vienen con FlowApp. El superadmin las
 * agrega al catálogo desde la consola (nacen sin publicar). No llevan credenciales.
 *
 * Están marcadas «beta» hasta probarlas con una cuenta real de cada servicio.
 */
import { hotmart } from "./hotmart";
import { automatizaciones } from "./automatizaciones";
import { woocommerce } from "./woocommerce";

export interface BuiltinTemplate {
  slug: string;
  name: string;
  description: string;
  category: string;
  /** Pasos para conectarla, una línea por paso. */
  setupGuide: string;
  manifest: Record<string, unknown>;
}

export const BUILTIN_TEMPLATES: BuiltinTemplate[] = [woocommerce, hotmart, automatizaciones];
