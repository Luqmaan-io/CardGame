import { useEffect } from 'react';
import { Dimensions, Platform } from 'react-native';
import * as ScreenOrientation from 'expo-screen-orientation';

import { BREAKPOINTS } from '../utils/responsive';

/**
 * Tablets may rotate; phones stay portrait.
 *
 * The hand is a wide fan along the bottom of the screen, which needs height to
 * sit under the table. On a phone in landscape there isn't enough of either, so
 * phones are pinned to portrait. Tablets have room for both orientations and
 * feel broken if they refuse to rotate.
 *
 * app.json declares the iOS orientations natively per device idiom; this covers
 * Android, where that cannot be expressed in the manifest, and keeps both
 * platforms on one code path.
 */
export function useOrientationLock(): void {
  useEffect(() => {
    if (Platform.OS === 'web') return;

    // Measured once at startup: a device's physical size does not change, and
    // reading it from the window avoids a rotation feeding back into the lock.
    const { width, height } = Dimensions.get('screen');
    const shortSide = Math.min(width, height);
    const isTablet = shortSide >= BREAKPOINTS.tablet;

    let cancelled = false;

    (async () => {
      try {
        if (isTablet) {
          await ScreenOrientation.unlockAsync();
        } else {
          await ScreenOrientation.lockAsync(
            ScreenOrientation.OrientationLock.PORTRAIT_UP
          );
        }
      } catch (err) {
        // Orientation control is unavailable on some devices and in Expo Go on
        // web. The layout handles any orientation, so this is not fatal.
        if (!cancelled) {
          console.warn('[orientation] could not apply lock:', err);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);
}
