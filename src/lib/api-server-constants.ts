/**
 * The fixed port and addresses of the local HTTP API that the app runs on this computer.
 * The health address answers when the API is up, so callers can check that it is running.
 */
export const API_SERVER_PORT = 19828
export const API_SERVER_BASE_URL = `http://127.0.0.1:${API_SERVER_PORT}`
export const API_SERVER_HEALTH_URL = `${API_SERVER_BASE_URL}/api/v1/health`
