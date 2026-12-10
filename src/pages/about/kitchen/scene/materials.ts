import { Color, DoubleSide, MeshStandardMaterial } from 'three'

export const brass = new MeshStandardMaterial({ color: '#c8994a', metalness: 1, roughness: 0.28 })
// Drawn from both sides, so the inside of the jug shows when it tips.
export const steel = new MeshStandardMaterial({ color: '#d9d9d5', metalness: 1, roughness: 0.2, side: DoubleSide })
export const milk = new MeshStandardMaterial({ color: '#ffffff', roughness: 0.3, emissive: '#fff4e2', emissiveIntensity: 0.1 })
export const darkWood = new MeshStandardMaterial({ color: '#3d2a1f', roughness: 0.5 })
export const milkColor = new Color('#ffffff')
export const doughColor = new Color('#ebd5a6')
export const silverColor = new Color('#f3f3ef')
