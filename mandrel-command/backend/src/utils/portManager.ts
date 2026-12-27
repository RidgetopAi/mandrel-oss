/**
 * Port Management Utilities for Mandrel Command Backend
 * Port assignment: environment / preferred / default resolution only.
 */

import { logger } from '../config/logger';

/** Default port per service when nothing is configured. */
const DEFAULT_PORTS: Record<string, number> = {
  'mandrel-mcp': 8080,
  'mandrel-command-dev': 5000,
  'mandrel-command-prod': 5001,
  'mandrel-mcp-bridge': 8081
};

class PortManager {
  /**
   * Get dynamic port assignment for a service
   * Returns PORT=0 for dynamic assignment if configured, otherwise returns default port
   */
  public async assignPort(serviceName: string, preferredPort?: number): Promise<number> {
    // Support both MANDREL_ (preferred) and AIDIS_ (deprecated) env var prefixes
    const mandrelEnvVar = `MANDREL_${serviceName.toUpperCase().replace(/-/g, '_')}_PORT`;
    const aidisEnvVar = `AIDIS_${serviceName.toUpperCase().replace(/-/g, '_')}_PORT`;

    // Check MANDREL_ first, then fall back to AIDIS_
    let envPort = process.env[mandrelEnvVar]; // env-read: dynamic(port var name built from serviceName -> MANDREL_<SVC>_PORT)
    if (!envPort && process.env[aidisEnvVar]) { // env-read: dynamic(AIDIS_<SVC>_PORT fallback)
      envPort = process.env[aidisEnvVar]; // env-read: dynamic(AIDIS_<SVC>_PORT fallback)
      logger.warn(`\u26a0\ufe0f  ${aidisEnvVar} is deprecated. Use ${mandrelEnvVar} instead.`);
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

    // Fall back to generic PORT environment variable
    if (process.env.PORT) {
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
    const defaultPort = DEFAULT_PORTS[serviceName] || 5000;
    logger.info(`Using default port ${defaultPort} for ${serviceName}`);
    return defaultPort;
  }

  /**
   * Get environment variable name for a service port
   */
  public static getPortEnvVar(serviceName: string): string {
    return `MANDREL_${serviceName.toUpperCase().replace(/-/g, '_')}_PORT`;
  }

  /**
   * Log discovered ports for debugging
   */
  public async logPortConfiguration(serviceName: string, assignedPort: number): Promise<void> {
    const envVar = PortManager.getPortEnvVar(serviceName);
    const envValue = process.env[envVar] || process.env.PORT; // env-read: dynamic(port var name from getPortEnvVar; literal PORT also read)

    logger.info(`🔧 Port Configuration for ${serviceName}:`);
    logger.info(`   📡 Assigned Port: ${assignedPort}`);
    logger.info(`   🔧 Environment Variable: ${envVar}=${envValue || 'unset'}`);
    logger.info(`   ⚡ Dynamic Assignment: ${envValue === '0' ? 'YES' : 'NO'}`);
    logger.info(`   🆔 Process ID: ${process.pid}`);
  }
}

// Export singleton instance
export const portManager = new PortManager();