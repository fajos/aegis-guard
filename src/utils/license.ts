import { Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import Purchases, {
  CustomerInfo,
  PurchasesPackage,
  PurchasesStoreProduct,
  LOG_LEVEL,
} from 'react-native-purchases';
import { AdGuardVpn } from '../native/AdGuardVpnModule';

export const REVENUECAT_APPLE_API_KEY = 'appl_CGaRZbQRSoQkJGBcWTcVFUAfPyh';

export const LIFETIME_PRODUCT_IDS = [
  'com.fajostech.aegisguard.lifetime',
  'aegis_lifetime_pro',
  'lifetime_pro',
] as const;

export const TRIAL_DURATION_MS = 7 * 24 * 60 * 60 * 1000; // 7 Days (168 Hours)
export const CURRENT_BUILD_VERSION = '1.0.16';

const LICENSE_STORAGE_KEYS = {
  INSTALL_TIME: '@aegis_first_install_time',
  LIFETIME_PURCHASED: '@aegis_lifetime_purchased',
  BUILD_VERSION: '@aegis_build_version_installed',
};

export interface LicenseState {
  isTrialActive: boolean;
  isLifetimePurchased: boolean;
  isPremium: boolean; // true if trial is active OR lifetime is purchased
  daysRemaining: number;
  hoursRemaining: number;
  minutesRemaining: number;
  totalMsRemaining: number;
  isLoaded: boolean;
}

export interface PurchaseResult {
  success: boolean;
  userCancelled?: boolean;
  error?: string;
}

export interface RestoreResult {
  success: boolean;
  restored: boolean;
  error?: string;
}

let cachedLicenseState: LicenseState = {
  isTrialActive: true,
  isLifetimePurchased: false,
  isPremium: true,
  daysRemaining: 7,
  hoursRemaining: 0,
  minutesRemaining: 0,
  totalMsRemaining: TRIAL_DURATION_MS,
  isLoaded: false,
};

type LicenseListener = (state: LicenseState) => void;
const listeners = new Set<LicenseListener>();

function notifyListeners() {
  listeners.forEach((listener) => {
    try {
      listener(cachedLicenseState);
    } catch (e) {
      console.error('[license] Error notifying listener:', e);
    }
  });
}

let isRevenueCatConfigured = false;
let listenerRegistered = false;

/**
 * Ensures the RevenueCat SDK is configured and ready before invoking StoreKit APIs.
 */
export async function ensurePurchasesConfigured(): Promise<boolean> {
  if (Platform.OS !== 'ios') return false;
  initPurchases();
  try {
    if (await Purchases.isConfigured()) {
      return true;
    }
    Purchases.setLogLevel(LOG_LEVEL.DEBUG);
    Purchases.configure({ apiKey: REVENUECAT_APPLE_API_KEY });
    isRevenueCatConfigured = true;
    return await Purchases.isConfigured();
  } catch (e) {
    console.warn('[license] ensurePurchasesConfigured failed:', e);
    return false;
  }
}

/**
 * Checks whether a CustomerInfo object from RevenueCat contains an active lifetime or pro entitlement
 */
export function isCustomerEntitled(customerInfo: CustomerInfo | null | undefined): boolean {
  if (!customerInfo) return false;

  // 1. Any active entitlement in RevenueCat (e.g. 'pro', 'premium', 'lifetime')
  const activeEntitlements = customerInfo.entitlements?.active;
  if (activeEntitlements && Object.keys(activeEntitlements).length > 0) {
    return true;
  }

  // 2. Non-subscription transactions (e.g. lifetime non-consumable purchase)
  if (customerInfo.nonSubscriptionTransactions && customerInfo.nonSubscriptionTransactions.length > 0) {
    return true;
  }

  // 3. All purchased product identifiers recorded by StoreKit
  if (customerInfo.allPurchasedProductIdentifiers && customerInfo.allPurchasedProductIdentifiers.length > 0) {
    return true;
  }

  return false;
}

/**
 * Initializes RevenueCat SDK with the Apple Public API Key
 */
export function initPurchases(): void {
  if (isRevenueCatConfigured) return;

  if (Platform.OS === 'ios') {
    try {
      Purchases.setLogLevel(LOG_LEVEL.DEBUG);
      Purchases.configure({ apiKey: REVENUECAT_APPLE_API_KEY });
      isRevenueCatConfigured = true;

      if (!listenerRegistered) {
        listenerRegistered = true;
        // Listen for customer info updates (e.g. family sharing, renewals, or restores)
        Purchases.addCustomerInfoUpdateListener((customerInfo) => {
          if (isCustomerEntitled(customerInfo)) {
            AsyncStorage.setItem(LICENSE_STORAGE_KEYS.LIFETIME_PURCHASED, 'true').then(() => {
              getLicenseState().then(notifyListeners);
            });
          }
        });
      }

      // Synchronize initial customer info in background
      Purchases.getCustomerInfo()
        .then((customerInfo) => {
          if (isCustomerEntitled(customerInfo)) {
            AsyncStorage.setItem(LICENSE_STORAGE_KEYS.LIFETIME_PURCHASED, 'true').then(() => {
              getLicenseState().then(notifyListeners);
            });
          }
        })
        .catch((e) => {
          console.warn('[license] RevenueCat initial getCustomerInfo note:', e?.message || e);
        });
    } catch (e) {
      isRevenueCatConfigured = false;
      console.error('[license] Failed to configure RevenueCat Purchases:', e);
    }
  }
}

/**
 * Computes current license state based on stored install time & lifetime purchase status
 */
export async function getLicenseState(): Promise<LicenseState> {
  try {
    const [installTimeStr, lifetimePurchasedStr, installedBuild] = await Promise.all([
      AsyncStorage.getItem(LICENSE_STORAGE_KEYS.INSTALL_TIME),
      AsyncStorage.getItem(LICENSE_STORAGE_KEYS.LIFETIME_PURCHASED),
      AsyncStorage.getItem(LICENSE_STORAGE_KEYS.BUILD_VERSION),
    ]);

    const isLifetimePurchased = lifetimePurchasedStr === 'true';
    const now = Date.now();
    let installTime: number;

    // Fresh 7-day trial on first install OR when updating to this build (if not already lifetime)
    if (!installTimeStr || (!isLifetimePurchased && installedBuild !== CURRENT_BUILD_VERSION)) {
      installTime = now;
      await Promise.all([
        AsyncStorage.setItem(LICENSE_STORAGE_KEYS.INSTALL_TIME, String(installTime)),
        AsyncStorage.setItem(LICENSE_STORAGE_KEYS.BUILD_VERSION, CURRENT_BUILD_VERSION),
      ]);
    } else {
      installTime = parseInt(installTimeStr, 10);
      if (isNaN(installTime)) {
        installTime = now;
        await AsyncStorage.setItem(LICENSE_STORAGE_KEYS.INSTALL_TIME, String(installTime));
      }
    }

    const elapsedMs = Math.max(0, now - installTime);
    const totalMsRemaining = Math.max(0, TRIAL_DURATION_MS - elapsedMs);
    const isTrialActive = totalMsRemaining > 0;
    const isPremium = isLifetimePurchased || isTrialActive;

    const daysRemaining = Math.floor(totalMsRemaining / (24 * 60 * 60 * 1000));
    const hoursRemaining = Math.floor(
      (totalMsRemaining % (24 * 60 * 60 * 1000)) / (60 * 60 * 1000)
    );
    const minutesRemaining = Math.floor(
      (totalMsRemaining % (60 * 60 * 1000)) / (60 * 1000)
    );

    cachedLicenseState = {
      isTrialActive,
      isLifetimePurchased,
      isPremium,
      daysRemaining,
      hoursRemaining,
      minutesRemaining,
      totalMsRemaining,
      isLoaded: true,
    };

    // Keep native DNS engine in sync with premium status
    if (AdGuardVpn && typeof AdGuardVpn.setLicenseState === 'function') {
      AdGuardVpn.setLicenseState(isPremium).catch(() => {});
    }

    return cachedLicenseState;
  } catch (e) {
    console.error('[license] Failed to get license state:', e);
    return cachedLicenseState;
  }
}

/**
 * Subscribes a callback to live license state changes
 */
export function subscribeLicense(listener: LicenseListener): () => void {
  listeners.add(listener);
  // Emit current cached state immediately
  if (cachedLicenseState.isLoaded) {
    listener(cachedLicenseState);
  } else {
    getLicenseState().then(listener);
  }
  return () => {
    listeners.delete(listener);
  };
}

function pickLifetimePackage(offerings: Awaited<ReturnType<typeof Purchases.getOfferings>>): PurchasesPackage | null {
  const pickFrom = (pkgs: PurchasesPackage[]): PurchasesPackage | null => {
    if (!pkgs || pkgs.length === 0) return null;
    return (
      pkgs.find((p) => p.product?.identifier === LIFETIME_PRODUCT_IDS[0]) ||
      pkgs.find((p) => p.packageType === Purchases.PACKAGE_TYPE.LIFETIME) ||
      pkgs[0]
    );
  };

  if (offerings.current?.availablePackages?.length) {
    return offerings.current.lifetime || pickFrom(offerings.current.availablePackages);
  }
  for (const offering of Object.values(offerings.all || {})) {
    if (offering.availablePackages?.length) {
      return offering.lifetime || pickFrom(offering.availablePackages);
    }
  }
  return null;
}

async function fetchDirectNonSubscriptionProduct(): Promise<PurchasesStoreProduct | null> {
  try {
    const products = await Purchases.getProducts(
      [...LIFETIME_PRODUCT_IDS],
      Purchases.PRODUCT_CATEGORY.NON_SUBSCRIPTION
    );
    if (products && products.length > 0) {
      return (
        products.find((p) => p.identifier === LIFETIME_PRODUCT_IDS[0]) ||
        products[0]
      );
    }
  } catch (e) {
    console.warn('[license] Direct getProducts(NON_SUBSCRIPTION) failed:', e);
  }
  return null;
}

/**
 * Fetches the active Lifetime Pro package from RevenueCat offerings
 */
export async function getLifetimePackage(): Promise<PurchasesPackage | null> {
  try {
    if (Platform.OS === 'ios') {
      const configured = await ensurePurchasesConfigured();
      if (!configured) return null;
      const offerings = await Purchases.getOfferings();
      return pickLifetimePackage(offerings);
    }
  } catch (e) {
    console.warn('[license] Failed to fetch offerings:', e);
  }
  return null;
}

/**
 * Fetches localized price string from RevenueCat Offerings or direct StoreKit NON_SUBSCRIPTION product lookup.
 */
export async function getLifetimePriceString(): Promise<string | null> {
  if (Platform.OS !== 'ios') return null;
  const pkg = await getLifetimePackage();
  if (pkg?.product?.priceString) {
    return pkg.product.priceString;
  }
  const configured = await ensurePurchasesConfigured();
  if (!configured) return null;
  const direct = await fetchDirectNonSubscriptionProduct();
  return direct?.priceString || null;
}

async function persistLifetimeUnlock(): Promise<void> {
  await AsyncStorage.setItem(LICENSE_STORAGE_KEYS.LIFETIME_PURCHASED, 'true');
  await getLicenseState();
  notifyListeners();
}

function formatStoreErrorMessage(e: any): string {
  const code = String(e?.code ?? '');
  const codes = Purchases.PURCHASES_ERROR_CODE;
  if (code === codes.NETWORK_ERROR || code === codes.OFFLINE_CONNECTION_ERROR) {
    return 'Network connection to the App Store timed out. Check your internet connection and try again.';
  }
  if (code === codes.PURCHASE_NOT_ALLOWED_ERROR) {
    return 'In-App Purchases are restricted or disabled on this device. Check Screen Time or App Store settings.';
  }
  if (code === codes.PAYMENT_PENDING_ERROR) {
    return 'Your payment is pending approval (for example, Ask to Buy). Lifetime Pro will unlock automatically once approved.';
  }
  if (code === codes.STORE_PROBLEM_ERROR || code === codes.PRODUCT_REQUEST_TIMED_OUT_ERROR) {
    return 'The App Store is temporarily unavailable in this environment. Please try again in a moment.';
  }
  return e?.message || 'Unable to complete in-app purchase right now. Please try again.';
}

/**
 * Unlocks Lifetime Pro Access via RevenueCat and Apple StoreKit
 */
export async function purchaseLifetime(): Promise<PurchaseResult> {
  try {
    if (Platform.OS === 'ios') {
      const configured = await ensurePurchasesConfigured();
      if (!configured) {
        return {
          success: false,
          error: 'Store service is initializing. Please try again in a moment.',
        };
      }

      const canPay = await Purchases.canMakePayments().catch(() => true);
      if (!canPay) {
        return {
          success: false,
          error: 'In-App Purchases are disabled or restricted on this Apple ID / device.',
        };
      }

      let packageToBuy: PurchasesPackage | null = null;
      try {
        const offerings = await Purchases.getOfferings();
        packageToBuy = pickLifetimePackage(offerings);
      } catch (offeringsErr) {
        console.warn('[license] getOfferings failed, trying direct StoreKit lookup:', offeringsErr);
      }

      if (packageToBuy) {
        const result = await Purchases.purchasePackage(packageToBuy);
        if (isCustomerEntitled(result.customerInfo)) {
          await persistLifetimeUnlock();
          return { success: true };
        }
        // Retry receipt/entitlement sync once in case StoreKit 2 finished before RevenueCat propagated entitlement
        const synced = await Purchases.syncPurchasesForResult().catch(() => null);
        const refreshed = synced?.customerInfo || (await Purchases.getCustomerInfo().catch(() => null));
        if (isCustomerEntitled(refreshed) || result.productIdentifier === packageToBuy.product.identifier) {
          await persistLifetimeUnlock();
          return { success: true };
        }
        return { success: false, error: 'Purchase completed, but license verification is still syncing. Please tap Restore Purchases.' };
      }

      // Direct non-consumable StoreKit lookup (handles missing/unlinked Offering packages cleanly)
      const directProduct = await fetchDirectNonSubscriptionProduct();
      if (directProduct) {
        const result = await Purchases.purchaseStoreProduct(directProduct);
        if (isCustomerEntitled(result.customerInfo)) {
          await persistLifetimeUnlock();
          return { success: true };
        }
        const synced = await Purchases.syncPurchasesForResult().catch(() => null);
        const refreshed = synced?.customerInfo || (await Purchases.getCustomerInfo().catch(() => null));
        if (isCustomerEntitled(refreshed) || result.productIdentifier === directProduct.identifier) {
          await persistLifetimeUnlock();
          return { success: true };
        }
        return { success: false, error: 'Purchase completed, but license verification is still syncing. Please tap Restore Purchases.' };
      }

      return {
        success: false,
        error: 'Unable to reach the App Store product catalog right now. Please check your connection and try again.',
      };
    } else {
      // Android / Simulator fallback
      await persistLifetimeUnlock();
      return { success: true };
    }
  } catch (e: any) {
    const code = String(e?.code ?? '');
    if (e?.userCancelled || code === Purchases.PURCHASES_ERROR_CODE.PURCHASE_CANCELLED_ERROR) {
      return { success: false, userCancelled: true };
    }

    // Two-device or interrupted non-consumable purchase: auto-restore & unlock instead of showing an error
    if (
      code === Purchases.PURCHASES_ERROR_CODE.PRODUCT_ALREADY_PURCHASED_ERROR ||
      code === Purchases.PURCHASES_ERROR_CODE.RECEIPT_ALREADY_IN_USE_ERROR
    ) {
      try {
        const restoredInfo = await Purchases.restorePurchases();
        if (isCustomerEntitled(restoredInfo)) {
          await persistLifetimeUnlock();
          return { success: true };
        }
      } catch (restoreErr) {
        console.warn('[license] Auto-restore after already-purchased failed:', restoreErr);
      }
    }

    console.error('[license] purchaseLifetime error:', code, e?.readableErrorCode, e?.underlyingErrorMessage, e?.message);
    return { success: false, error: formatStoreErrorMessage(e) };
  }
}

/**
 * Restores past in-app purchases via RevenueCat & Apple StoreKit
 */
export async function restorePurchases(): Promise<RestoreResult> {
  try {
    if (Platform.OS === 'ios') {
      const configured = await ensurePurchasesConfigured();
      if (!configured) {
        return { success: false, restored: false, error: 'Store service is still initializing. Please try again.' };
      }
      const customerInfo = await Purchases.restorePurchases();
      const hasPurchased = isCustomerEntitled(customerInfo);
      if (hasPurchased) {
        await AsyncStorage.setItem(LICENSE_STORAGE_KEYS.LIFETIME_PURCHASED, 'true');
      }
      await getLicenseState();
      notifyListeners();
      return { success: true, restored: hasPurchased };
    } else {
      const purchased = await AsyncStorage.getItem(LICENSE_STORAGE_KEYS.LIFETIME_PURCHASED);
      const hasBought = purchased === 'true';
      await getLicenseState();
      notifyListeners();
      return { success: true, restored: hasBought };
    }
  } catch (e: any) {
    console.error('[license] restorePurchases error:', e);
    return { success: false, restored: false, error: formatStoreErrorMessage(e) };
  }
}

/**
 * Debug/Testing utility: Simulates trial expiration or resets trial
 */
export async function resetTrialForTesting(daysOffset: number = 0): Promise<void> {
  const simulatedInstallTime = Date.now() - daysOffset * 24 * 60 * 60 * 1000;
  await AsyncStorage.setItem(LICENSE_STORAGE_KEYS.INSTALL_TIME, String(simulatedInstallTime));
  await AsyncStorage.setItem(LICENSE_STORAGE_KEYS.LIFETIME_PURCHASED, 'false');
  await getLicenseState();
  notifyListeners();
}

// Automatically initialize license check & RevenueCat on import
getLicenseState().catch(() => {});
initPurchases();
