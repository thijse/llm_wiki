/**
 * Installs the window's workflow ports as a side effect of being imported.
 * Importing this file early makes sure workflow code in the window finds its ports ready.
 */
import { installScreenPorts } from "./screen"

// Imported by main.tsx right after the platform host, before any workflow code runs.
installScreenPorts()
