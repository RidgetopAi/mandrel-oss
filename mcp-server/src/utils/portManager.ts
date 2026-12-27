/**
 * Port Management Utilities
 * Port assignment for the MCP server: environment / preferred / default resolution only.
 */

import { logger } from './logger.js';

/**
 * Documented port variable per service, where it differs from the name derived from the service id.
 * The MCP server's documented setting is MANDREL_MCP_PORT (.env.example); the derived
 * MANDREL_AIDIS_MCP_PORT / AIDIS_AIDIS_MCP_PORT remain as deprecated aliases.
 */
export const DOCUMENTED_PORT_VARS: Record<string, string> = {
  'aidis-mcp': 'MANDREL_MCP_PORT'
};

export interface ResolvedPortEnv {
  /** Raw value of the winning variable, or undefined when none is set. */
  value: string | undefined;
  /** The name that should be used (documented name). */
  preferredName: string;
  /** Set when the value came from a deprecated alias (and the preferred name is unset). */
  deprecatedName?: string;
}

/** Pure env lookup: documented name wins; deprecated aliases are consulted only when it is unset. */
export function resolvePortEnv(serviceName: string, env: NodeJS.ProcessEnv): ResolvedPortEnv {
  const derived = serviceName.toUpperCase().replace(/-/g, '_');
  const mandrelDerived = `MANDREL_${derived}_PORT`;
  const preferredName = DOCUMENTED_PORT_VARS[serviceName] ?? mandrelDerived;
  const aliases = [mandrelDerived, `AIDIS_${derived}_PORT`].filter((n) => n !== preferredName);
  if (env[preferredName]) return { value: env[preferredName], preferredName };
  for (const name of aliases) {
    if (env[name]) return { value: env[name], preferredName, deprecatedName: name };
  }
  return { value: undefined, preferredName };
}

/** Default port per service when nothing is configured. */
const DEFAULT_PORTS: Record<string, number> = {
  'aidis-mcp': 8080,
  'aidis-command-dev': 5000,
  'aidis-command-prod': 5001,
  'aidis-mcp-bridge': 8081
};

class PortManager {

  /**
   * Get dynamic port assignment for a service
   * Returns PORT=0 for dynamic assignment if configured, otherwise returns default port
   */
  public async assignPort(serviceName: string, preferredPort?: number): Promise<number> {
    const { value: envPort, deprecatedName, preferredName } = resolvePortEnv(serviceName, process.env); // env-read: object-passthrough(resolvePortEnv reads MANDREL_<SVC>_PORT / the documented MANDREL_MCP_PORT / AIDIS_<SVC>_PORT from the env it is handed)

    // Log deprecation warning (once per assignment) if only an old name is used
    if (deprecatedName) {
      logger.warn(`⚠️  ${deprecatedName} is deprecated. Use ${preferredName} instead.`);
    }

    // Check specific environment variable first
    if (envPort === '0') {
      logger.info(`Dynamic port assignment requested for ${serviceName}`);
      return 0; // Let the server choose
    }

    if (envPort && envPort !== '0') {
      const port = parseInt(envPort, 10);
      if (!isNaN(port)) {
        logger.info(`Using configured port ${port} for ${serviceName}`);
        return port;
      }
    }

    // Fall back to generic PORT environment variable for command services
    if (serviceName.includes('command') && process.env.PORT) {
      const genericPort = process.env.PORT;
      if (genericPort === '0') {
        logger.info(`Dynamic port assignment requested for ${serviceName} via PORT`);
        return 0;
      }
      const port = parseInt(genericPort, 10);
      if (!isNaN(port)) {
        logger.info(`Using generic PORT ${port} for ${serviceName}`);
        return port;
      }
    }

    // Use preferred port if provided
    if (preferredPort) {
      logger.info(`Using preferred port ${preferredPort} for ${serviceName}`);
      return preferredPort;
    }

    // Fall back to default port
    const defaultPort = DEFAULT_PORTS[serviceName] || 8080;
    logger.info(`Using default port ${defaultPort} for ${serviceName}`);
    return defaultPort;
  }

  /**
   * Get environment variable name for a service port (returns new MANDREL_ name)
   */
  public static getPortEnvVar(serviceName: string): string {
    return `MANDREL_${serviceName.toUpperCase().replace(/-/g, '_')}_PORT`;
  }

  /**
   * Log discovered ports for debugging
   */
  public async logPortConfiguration(serviceName: string, assignedPort: number): Promise<void> {
    const envVar = PortManager.getPortEnvVar(serviceName);
    const envValue = process.env[envVar]; // env-read: dynamic(port var name from PortManager.getPortEnvVar(serviceName))

    logger.info(`Port configuration for ${serviceName}`, {
      serviceName,
      assignedPort,
      environmentVariable: envVar,
      environmentValue: envValue,
      isDynamic: envValue === '0' || assignedPort === 0,
      pid: process.pid
    } as any);

    logger.info(`🔧 Port Configuration for ${serviceName}:`);
    logger.info(`   📡 Assigned Port: ${assignedPort}`);
    logger.info(`   🔧 Environment Variable: ${envVar}=${envValue || 'unset'}`);
    logger.info(`   ⚡ Dynamic Assignment: ${envValue === '0' ? 'YES' : 'NO'}`);
    logger.info(`   🆔 Process ID: ${process.pid}`);
  }
}

// Export singleton instance
export const portManager = new PortManager();