#import <AuthenticationServices/AuthenticationServices.h>
#import <CommonCrypto/CommonDigest.h>
#import <React/RCTBridgeModule.h>
#import <Security/Security.h>
#import <UIKit/UIKit.h>
#import <math.h>
#import "pubkyring-Swift.h"

// App side of the passkey provider (src/passkey/native.ts). Writes the non-secret snapshot to the
// App Group for the extension (ios/PubkyRingCredentialProvider) and keeps the system's passkey
// identity store in step with it. Passkey APIs need iOS 17; the app itself supports 15.1.

static NSString *const kSnapshotFileName = @"passkey_snapshot.json";
static NSString *const kRegisteredRpIdsKey = @"passkey.registeredRpIds";
static NSString *const kCeremonyKeyService = @"pubky-passkey-ceremony";
static NSString *const kErrorDomain = @"pubky_passkey";
static const NSUInteger kMaxRegisteredRpIdsPerPubky = 20;
static const NSTimeInterval kRegisteredRpIdLifetimeSeconds = 90.0 * 24.0 * 60.0 * 60.0;
static const NSUInteger kMaxRelayPostBodyBytes = 16384;

@interface PubkyNoRedirectSessionDelegate : NSObject <NSURLSessionTaskDelegate>
@end

@implementation PubkyNoRedirectSessionDelegate
- (void)URLSession:(NSURLSession *)session
              task:(NSURLSessionTask *)task
willPerformHTTPRedirection:(NSHTTPURLResponse *)response
        newRequest:(NSURLRequest *)request
 completionHandler:(void (^)(NSURLRequest * _Nullable))completionHandler
{
  completionHandler(nil);
}
@end

static NSURLSession *NoRedirectRelaySession(void)
{
  static NSURLSession *session = nil;
  static PubkyNoRedirectSessionDelegate *delegate = nil;
  static dispatch_once_t onceToken;
  dispatch_once(&onceToken, ^{
    NSURLSessionConfiguration *config = [NSURLSessionConfiguration ephemeralSessionConfiguration];
    config.HTTPShouldSetCookies = NO;
    config.HTTPCookieAcceptPolicy = NSHTTPCookieAcceptPolicyNever;
    config.URLCache = nil;
    config.requestCachePolicy = NSURLRequestReloadIgnoringLocalCacheData;
    delegate = [PubkyNoRedirectSessionDelegate new];
    session = [NSURLSession sessionWithConfiguration:config delegate:delegate delegateQueue:nil];
  });
  return session;
}

static NSString *AppGroup(void)
{
  NSString *group = [[NSBundle mainBundle] objectForInfoDictionaryKey:@"PubkyAppGroup"];
  return group.length > 0 ? group : nil;
}

static NSString *PasskeyKeychainGroup(void)
{
  NSString *prefix = [[NSBundle mainBundle] objectForInfoDictionaryKey:@"AppIdentifierPrefix"];
  if (![prefix isKindOfClass:[NSString class]]) {
    prefix = @"";
  }
  return [prefix stringByAppendingString:@"app.pubkyring.passkey"];
}

static NSString *Base64UrlEncode(NSData *data)
{
  NSString *base64 = [data base64EncodedStringWithOptions:0];
  NSString *urlSafe = [[base64 stringByReplacingOccurrencesOfString:@"+" withString:@"-"]
      stringByReplacingOccurrencesOfString:@"/" withString:@"_"];
  return [urlSafe stringByReplacingOccurrencesOfString:@"=" withString:@""];
}

// SHA-256("pubky-ring-credential-v1" || 0 || rpId || 0 || pubky), first 16 bytes.
// Same as PasskeyShared.credentialId (Swift) and PubkyWebAuthn.credentialId (Android).
static NSData *CredentialId(NSString *rpId, NSString *pubky)
{
  NSMutableData *input = [[@"pubky-ring-credential-v1" dataUsingEncoding:NSUTF8StringEncoding] mutableCopy];
  uint8_t zero = 0;
  [input appendBytes:&zero length:1];
  [input appendData:[rpId dataUsingEncoding:NSUTF8StringEncoding]];
  [input appendBytes:&zero length:1];
  [input appendData:[pubky dataUsingEncoding:NSUTF8StringEncoding]];
  uint8_t digest[CC_SHA256_DIGEST_LENGTH];
  CC_SHA256(input.bytes, (CC_LONG)input.length, digest);
  return [NSData dataWithBytes:digest length:16];
}

static NSString *ShortPubky(NSString *pubky)
{
  if (pubky.length <= 12) {
    return pubky;
  }
  return [NSString stringWithFormat:@"%@…%@", [pubky substringToIndex:6], [pubky substringFromIndex:pubky.length - 6]];
}

static NSString *CanonicalPubky(NSString *pubky)
{
  if ([pubky hasPrefix:@"pk:"]) {
    return [pubky substringFromIndex:3];
  }
  return pubky;
}

static NSDictionary<NSString *, NSNumber *> *SanitizedRpIdMap(id rawRegistered, NSTimeInterval now)
{
  NSTimeInterval cutoff = now - kRegisteredRpIdLifetimeSeconds;
  NSMutableDictionary<NSString *, NSNumber *> *valid = [NSMutableDictionary dictionary];
  if ([rawRegistered isKindOfClass:[NSDictionary class]]) {
    NSDictionary *dict = (NSDictionary *)rawRegistered;
    for (id key in dict) {
      id tsObj = dict[key];
      if ([key isKindOfClass:[NSString class]] && [tsObj isKindOfClass:[NSNumber class]]) {
        NSTimeInterval ts = [tsObj doubleValue];
        if (ts >= cutoff && ts <= now + 86400.0) {
          valid[(NSString *)key] = @(ts);
        }
      }
    }
  } else if ([rawRegistered isKindOfClass:[NSArray class]]) {
    NSArray *legacy = (NSArray *)rawRegistered;
    NSUInteger count = MIN(legacy.count, kMaxRegisteredRpIdsPerPubky);
    for (NSUInteger i = 0; i < count; i++) {
      id item = legacy[i];
      if ([item isKindOfClass:[NSString class]]) {
        valid[(NSString *)item] = @(now);
      }
    }
  }
  if (valid.count <= kMaxRegisteredRpIdsPerPubky) {
    return valid;
  }
  NSArray<NSString *> *sortedKeys = [[valid allKeys] sortedArrayUsingComparator:^NSComparisonResult(NSString *a, NSString *b) {
    double ta = [valid[a] doubleValue];
    double tb = [valid[b] doubleValue];
    if (ta != tb) {
      return ta > tb ? NSOrderedAscending : NSOrderedDescending;
    }
    return [a compare:b];
  }];
  NSMutableDictionary<NSString *, NSNumber *> *capped = [NSMutableDictionary dictionaryWithCapacity:kMaxRegisteredRpIdsPerPubky];
  for (NSUInteger i = 0; i < kMaxRegisteredRpIdsPerPubky; i++) {
    NSString *key = sortedKeys[i];
    capped[key] = valid[key];
  }
  return capped;
}

@interface PubkyPasskey : NSObject <RCTBridgeModule>
@end

@implementation PubkyPasskey {
  dispatch_queue_t _stateQueue;
  BOOL _identityStoreSynced;
  BOOL _identityStoreSyncInFlight;
  NSUInteger _syncGeneration;
  NSUInteger _syncEpoch;
  NSUInteger _inFlightSyncEpoch;
  NSMutableArray<dispatch_block_t> *_pendingSyncCompletions;
}

RCT_EXPORT_MODULE();

- (instancetype)init
{
  if ((self = [super init])) {
    _stateQueue = dispatch_queue_create("app.pubkyring.passkey.state", DISPATCH_QUEUE_SERIAL);
    _pendingSyncCompletions = [NSMutableArray array];
    NSNotificationCenter *center = [NSNotificationCenter defaultCenter];
    [center addObserver:self
               selector:@selector(handleAppWillResignActive)
                   name:UIApplicationWillResignActiveNotification
                 object:nil];
    [center addObserver:self
               selector:@selector(handleAppDidBecomeActive)
                   name:UIApplicationDidBecomeActiveNotification
                 object:nil];
  }
  return self;
}

- (void)dealloc
{
  [[NSNotificationCenter defaultCenter] removeObserver:self];
}

- (void)handleAppWillResignActive
{
  dispatch_async(_stateQueue, ^{
    // The user may enable, disable, or re-enable Ring in iOS Settings while Ring is inactive,
    // which clears ASCredentialIdentityStore. Require a fresh resync when active again.
    self->_syncEpoch += 1;
    self->_identityStoreSynced = NO;
  });
}

- (void)handleAppDidBecomeActive
{
  if (@available(iOS 17.0, *)) {
    if (![self providerSupported]) {
      return;
    }
    [[ASCredentialIdentityStore sharedStore] getCredentialIdentityStoreStateWithCompletion:^(ASCredentialIdentityStoreState *state) {
      if (state.enabled) {
        [self resyncStoredIdentitiesIfNeededWithCompletion:nil];
      } else {
        dispatch_async(self->_stateQueue, ^{
          self->_identityStoreSynced = NO;
        });
      }
    }];
  }
}

- (void)finishIdentityStoreSyncForGeneration:(NSUInteger)generation
                                       epoch:(NSUInteger)epoch
                                     success:(BOOL)success
{
  dispatch_async(_stateQueue, ^{
    if (generation != self->_syncGeneration) {
      return;
    }
    self->_identityStoreSyncInFlight = NO;
    self->_identityStoreSynced = success && (epoch == self->_syncEpoch);
    NSArray<dispatch_block_t> *completions = [self->_pendingSyncCompletions copy];
    [self->_pendingSyncCompletions removeAllObjects];
    for (dispatch_block_t block in completions) {
      block();
    }
  });
}

+ (BOOL)requiresMainQueueSetup
{
  return NO;
}

- (BOOL)providerSupported
{
  if (@available(iOS 17.0, *)) {
    return AppGroup() != nil;
  }
  return NO;
}

RCT_EXPORT_METHOD(writeSnapshot:(NSString *)json
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
{
  dispatch_async(_stateQueue, ^{
    NSString *group = AppGroup();
    NSURL *container = group ? [[NSFileManager defaultManager] containerURLForSecurityApplicationGroupIdentifier:group] : nil;
    if (!container) {
      reject(kErrorDomain, @"App Group is not configured (RING_APP_GROUP in ios/Config/Signing.xcconfig)", nil);
      return;
    }
    NSData *data = [json dataUsingEncoding:NSUTF8StringEncoding];
    NSError *error = nil;
    NSDictionary *snapshot = [NSJSONSerialization JSONObjectWithData:data options:0 error:&error];
    if (![snapshot isKindOfClass:[NSDictionary class]]) {
      reject(kErrorDomain, @"Snapshot is not a JSON object", error);
      return;
    }
    NSURL *url = [container URLByAppendingPathComponent:kSnapshotFileName];
    if (![data writeToURL:url options:NSDataWritingAtomic | NSDataWritingFileProtectionCompleteUntilFirstUserAuthentication error:&error]) {
      reject(kErrorDomain, @"Failed to write passkey snapshot", error);
      return;
    }
    if (@available(iOS 17.0, *)) {
      [self syncIdentities:snapshot group:group];
    }
    resolve(@YES);
  });
}

// One identity per pubky for every rpId Ring knows (PASSKEY_KNOWN_RP_IDS) plus every rpId the user
// registered through navigator.credentials.create() (written by the extension).
// Must be called on _stateQueue.
- (void)syncIdentities:(NSDictionary *)snapshot group:(NSString *)group API_AVAILABLE(ios(17.0))
{
  [self syncIdentities:snapshot group:group completion:nil];
}

// Must be called on _stateQueue.
- (void)syncIdentities:(NSDictionary *)snapshot
                 group:(NSString *)group
            completion:(nullable dispatch_block_t)completion API_AVAILABLE(ios(17.0))
{
  NSArray *knownRpIds = [snapshot[@"knownRpIds"] isKindOfClass:[NSArray class]] ? snapshot[@"knownRpIds"] : @[];
  NSArray *identities = [snapshot[@"identities"] isKindOfClass:[NSArray class]] ? snapshot[@"identities"] : @[];
  NSDictionary *registered = [[[NSUserDefaults alloc] initWithSuiteName:group] dictionaryForKey:kRegisteredRpIdsKey] ?: @{};
  NSTimeInterval now = [[NSDate date] timeIntervalSince1970];

  NSMutableArray<ASPasskeyCredentialIdentity *> *entries = [NSMutableArray array];
  for (NSDictionary *identity in identities) {
    NSString *pubky = [identity isKindOfClass:[NSDictionary class]] ? identity[@"pubky"] : nil;
    if (![pubky isKindOfClass:[NSString class]] || pubky.length == 0) {
      continue;
    }
    NSString *name = [identity[@"name"] isKindOfClass:[NSString class]] && [identity[@"name"] length] > 0
      ? identity[@"name"]
      : ShortPubky(pubky);
    NSMutableOrderedSet<NSString *> *rpIds = [NSMutableOrderedSet orderedSetWithArray:knownRpIds];
    NSDictionary<NSString *, NSNumber *> *sanitized = SanitizedRpIdMap(registered[pubky], now);
    NSArray<NSString *> *sortedRpIds = [[sanitized allKeys] sortedArrayUsingComparator:^NSComparisonResult(NSString *a, NSString *b) {
      double ta = [sanitized[a] doubleValue];
      double tb = [sanitized[b] doubleValue];
      if (ta != tb) {
        return ta > tb ? NSOrderedAscending : NSOrderedDescending;
      }
      return [a compare:b];
    }];
    for (NSString *rpId in sortedRpIds) {
      [rpIds addObject:rpId];
    }
    for (NSString *rpId in rpIds) {
      if (![rpId isKindOfClass:[NSString class]]) {
        continue;
      }
      [entries addObject:[[ASPasskeyCredentialIdentity alloc]
                           initWithRelyingPartyIdentifier:rpId
                                                 userName:name
                                             credentialID:CredentialId(rpId, pubky)
                                               userHandle:[pubky dataUsingEncoding:NSUTF8StringEncoding]
                                         recordIdentifier:pubky]];
    }
  }
  _syncGeneration += 1;
  NSUInteger generation = _syncGeneration;
  NSUInteger epoch = _syncEpoch;
  _identityStoreSynced = NO;
  _identityStoreSyncInFlight = YES;
  _inFlightSyncEpoch = epoch;
  if (completion) {
    [_pendingSyncCompletions addObject:[completion copy]];
  }
  [[ASCredentialIdentityStore sharedStore] replaceCredentialIdentityEntries:entries
                                                                completion:^(BOOL success, NSError *error) {
    if (!success) {
      NSLog(@"[PubkyPasskey] Identity store sync failed: %@", error);
    }
    [self finishIdentityStoreSyncForGeneration:generation epoch:epoch success:success];
  }];
}

- (void)resyncStoredIdentitiesIfAvailable API_AVAILABLE(ios(17.0))
{
  [self resyncStoredIdentitiesWithForce:YES completion:nil];
}

- (void)resyncStoredIdentitiesIfAvailableWithCompletion:(nullable dispatch_block_t)completion API_AVAILABLE(ios(17.0))
{
  [self resyncStoredIdentitiesWithForce:YES completion:completion];
}

- (void)resyncStoredIdentitiesIfNeededWithCompletion:(nullable dispatch_block_t)completion API_AVAILABLE(ios(17.0))
{
  [self resyncStoredIdentitiesWithForce:NO completion:completion];
}

- (void)resyncStoredIdentitiesWithForce:(BOOL)force
                             completion:(nullable dispatch_block_t)completion API_AVAILABLE(ios(17.0))
{
  dispatch_async(_stateQueue, ^{
    if (!force) {
      if (self->_identityStoreSynced) {
        if (completion) {
          completion();
        }
        return;
      }
      if (self->_identityStoreSyncInFlight && self->_inFlightSyncEpoch == self->_syncEpoch) {
        if (completion) {
          [self->_pendingSyncCompletions addObject:[completion copy]];
        }
        return;
      }
    }
    NSString *group = AppGroup();
    NSURL *container = group ? [[NSFileManager defaultManager] containerURLForSecurityApplicationGroupIdentifier:group] : nil;
    NSURL *url = container ? [container URLByAppendingPathComponent:kSnapshotFileName] : nil;
    NSData *data = url ? [NSData dataWithContentsOfURL:url] : nil;
    if (!data) {
      if (completion) {
        completion();
      }
      return;
    }
    id parsed = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
    if ([parsed isKindOfClass:[NSDictionary class]]) {
      [self syncIdentities:(NSDictionary *)parsed group:group completion:completion];
    } else if (completion) {
      completion();
    }
  });
}

RCT_EXPORT_METHOD(getProviderStatus:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
{
  BOOL supported = [self providerSupported];
  BOOL prfSupported = NO;
  if (@available(iOS 18.0, *)) {
    prfSupported = supported;
  }
  if (!supported) {
    resolve(@{@"supported": @NO, @"enabled": [NSNull null], @"prfSupported": @NO});
    return;
  }
  [[ASCredentialIdentityStore sharedStore] getCredentialIdentityStoreStateWithCompletion:^(ASCredentialIdentityStoreState *state) {
    NSDictionary *result = @{@"supported": @YES, @"enabled": @(state.enabled), @"prfSupported": @(prfSupported)};
    if (state.enabled) {
      if (@available(iOS 17.0, *)) {
        [self resyncStoredIdentitiesIfNeededWithCompletion:^{
          resolve(result);
        }];
        return;
      }
    } else {
      dispatch_async(self->_stateQueue, ^{
        self->_identityStoreSynced = NO;
      });
    }
    resolve(result);
  }];
}

RCT_EXPORT_METHOD(requestEnableProvider:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
{
  [PubkyPasskeySettingsBridge requestEnableProviderWithCompletion:^(NSNumber * _Nullable enabled, BOOL openedSettings) {
    NSDictionary *result = @{
      @"enabled": enabled ?: [NSNull null],
      @"openedSettings": @(openedSettings),
    };
    if (enabled.boolValue) {
      if (@available(iOS 17.0, *)) {
        [self resyncStoredIdentitiesIfAvailableWithCompletion:^{
          resolve(result);
        }];
        return;
      }
    }
    resolve(result);
  }];
}

RCT_EXPORT_METHOD(openProviderSettings:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
{
  [PubkyPasskeySettingsBridge openProviderSettingsWithCompletion:^(BOOL opened) {
    resolve(@(opened));
  }];
}

// Android-only: the iOS consent screen is native, inside the extension.
RCT_EXPORT_METHOD(completeRequest:(NSString *)requestId
                  pubky:(NSString *)pubky
                  userVerified:(BOOL)userVerified
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
{
  resolve(@NO);
}

RCT_EXPORT_METHOD(cancelRequest:(NSString *)requestId
                  message:(NSString *)message
                  refused:(BOOL)refused
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
{
  resolve(@NO);
}

// Android-only: on iOS, passkey consent and refusal reporting run natively inside
// PubkyRingCredentialProvider (`PasskeyReport.swift` using CryptoKit HPKE), and the
// React Native `PubkyPasskeyConsent` surface is never mounted. Keep the 4-argument
// bridge method exported for JS/native arity parity (H028) and fail closed so a stray
// caller can never fall back to sending a plaintext report.
RCT_EXPORT_METHOD(sealRefusalReport:(NSString *)epkBase64Url
                  nonceBase64Url:(NSString *)nonceBase64Url
                  rpId:(NSString *)rpId
                  reason:(NSString *)reason
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
{
  resolve([NSNull null]);
}

RCT_EXPORT_METHOD(sealPasskeyReadyHint:(NSString *)secretBase64Url
                  passkeyReady:(BOOL)passkeyReady
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
{
  if (![secretBase64Url isKindOfClass:[NSString class]]) {
    resolve([NSNull null]);
    return;
  }
  NSString *sealed = [PubkyReportCryptoBridge sealPasskeyReadyHintWithSecretBase64Url:secretBase64Url
                                                                         passkeyReady:passkeyReady];
  // Fail closed: callers never fall back to sending plaintext hints.
  resolve(sealed.length > 0 ? sealed : [NSNull null]);
}

RCT_EXPORT_METHOD(postRelayBytes:(NSString *)urlString
                  bodyBase64:(NSString *)bodyBase64
                  timeoutMs:(double)timeoutMs
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
{
  if (![urlString isKindOfClass:[NSString class]] || ![bodyBase64 isKindOfClass:[NSString class]]) {
    resolve(@NO);
    return;
  }
  NSURLComponents *components = [NSURLComponents componentsWithString:urlString];
  if (!components ||
      ![components.scheme.lowercaseString isEqualToString:@"https"] ||
      components.host.length == 0 ||
      components.user != nil ||
      components.password != nil ||
      components.query != nil ||
      components.fragment != nil) {
    resolve(@NO);
    return;
  }
  NSURL *url = components.URL;
  if (!url) {
    resolve(@NO);
    return;
  }
  NSData *body = [[NSData alloc] initWithBase64EncodedString:bodyBase64 options:0];
  if (!body || body.length == 0 || body.length > kMaxRelayPostBodyBytes) {
    resolve(@NO);
    return;
  }
  double clampedMs = (isfinite(timeoutMs) && timeoutMs > 0) ? fmin(fmax(timeoutMs, 100.0), 15000.0) : 1500.0;
  NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:url
                                                         cachePolicy:NSURLRequestReloadIgnoringLocalCacheData
                                                     timeoutInterval:clampedMs / 1000.0];
  request.HTTPMethod = @"POST";
  [request setValue:@"application/octet-stream" forHTTPHeaderField:@"Content-Type"];
  request.HTTPBody = body;

  NSURLSessionDataTask *task = [NoRedirectRelaySession()
      dataTaskWithRequest:request
        completionHandler:^(NSData * _Nullable data, NSURLResponse * _Nullable response, NSError * _Nullable error) {
          if (error || ![response isKindOfClass:[NSHTTPURLResponse class]]) {
            resolve(@NO);
            return;
          }
          NSInteger status = ((NSHTTPURLResponse *)response).statusCode;
          resolve(@(status >= 200 && status < 300));
        }];
  [task resume];
}

static void CollectRpIdsIntoSet(id rawRegistered, NSMutableSet<NSString *> *rpIds)
{
  if ([rawRegistered isKindOfClass:[NSDictionary class]]) {
    for (id key in (NSDictionary *)rawRegistered) {
      if ([key isKindOfClass:[NSString class]] && [(NSString *)key length] > 0) {
        [rpIds addObject:(NSString *)key];
      }
    }
  } else if ([rawRegistered isKindOfClass:[NSArray class]]) {
    for (id item in (NSArray *)rawRegistered) {
      if ([item isKindOfClass:[NSString class]] && [(NSString *)item length] > 0) {
        [rpIds addObject:(NSString *)item];
      }
    }
  }
}

static void DeleteCeremonyKeysForPubky(NSString *canonicalPubky, NSSet<NSString *> *rpIds)
{
  if (canonicalPubky.length == 0 || rpIds.count == 0) {
    return;
  }
  NSString *accessGroup = PasskeyKeychainGroup();
  for (NSString *rpId in rpIds) {
    NSString *account = Base64UrlEncode(CredentialId(rpId, canonicalPubky));
    NSDictionary *query = @{
      (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
      (__bridge id)kSecAttrService: kCeremonyKeyService,
      (__bridge id)kSecAttrAccount: account,
      (__bridge id)kSecAttrAccessGroup: accessGroup,
      (__bridge id)kSecAttrSynchronizable: @NO,
    };
    SecItemDelete((__bridge CFDictionaryRef)query);
  }
}

static void DeleteAllCeremonyKeys(void)
{
  NSDictionary *query = @{
    (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
    (__bridge id)kSecAttrService: kCeremonyKeyService,
    (__bridge id)kSecAttrAccessGroup: PasskeyKeychainGroup(),
    (__bridge id)kSecAttrSynchronizable: @NO,
  };
  SecItemDelete((__bridge CFDictionaryRef)query);
}

RCT_EXPORT_METHOD(pruneIdentity:(NSString *)pubky
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
{
  if (![pubky isKindOfClass:[NSString class]] || pubky.length == 0) {
    resolve(@NO);
    return;
  }
  NSString *canonical = CanonicalPubky(pubky);
  if (canonical.length == 0) {
    resolve(@NO);
    return;
  }
  NSString *prefixed = [@"pk:" stringByAppendingString:canonical];
  dispatch_async(_stateQueue, ^{
    NSString *group = AppGroup();
    if (!group) {
      resolve(@NO);
      return;
    }
    NSMutableSet<NSString *> *rpIdsToDelete = [NSMutableSet set];
    NSUserDefaults *defaults = [[NSUserDefaults alloc] initWithSuiteName:group];
    NSDictionary *registered = [defaults dictionaryForKey:kRegisteredRpIdsKey];
    if ([registered isKindOfClass:[NSDictionary class]]) {
      NSTimeInterval now = [[NSDate date] timeIntervalSince1970];
      NSMutableDictionary *cleaned = [NSMutableDictionary dictionary];
      for (id key in registered) {
        if (![key isKindOfClass:[NSString class]]) {
          continue;
        }
        NSString *keyStr = (NSString *)key;
        if ([keyStr isEqualToString:pubky] ||
            [keyStr isEqualToString:canonical] ||
            [keyStr isEqualToString:prefixed]) {
          CollectRpIdsIntoSet(registered[keyStr], rpIdsToDelete);
          continue;
        }
        NSDictionary<NSString *, NSNumber *> *sanitized = SanitizedRpIdMap(registered[keyStr], now);
        if (sanitized.count > 0) {
          cleaned[keyStr] = sanitized;
        }
      }
      if (cleaned.count == 0) {
        [defaults removeObjectForKey:kRegisteredRpIdsKey];
      } else {
        [defaults setObject:cleaned forKey:kRegisteredRpIdsKey];
      }
    }

    NSURL *container = [[NSFileManager defaultManager] containerURLForSecurityApplicationGroupIdentifier:group];
    NSURL *url = container ? [container URLByAppendingPathComponent:kSnapshotFileName] : nil;
    NSData *data = url ? [NSData dataWithContentsOfURL:url] : nil;
    if (data) {
      id parsed = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
      if ([parsed isKindOfClass:[NSDictionary class]]) {
        NSMutableDictionary *updated = [(NSDictionary *)parsed mutableCopy];
        CollectRpIdsIntoSet(updated[@"knownRpIds"], rpIdsToDelete);
        NSArray *identities = [updated[@"identities"] isKindOfClass:[NSArray class]] ? updated[@"identities"] : @[];
        NSMutableArray *filtered = [NSMutableArray arrayWithCapacity:identities.count];
        for (id item in identities) {
          if (![item isKindOfClass:[NSDictionary class]]) {
            continue;
          }
          NSDictionary *entry = (NSDictionary *)item;
          NSString *entryPubky = [entry[@"pubky"] isKindOfClass:[NSString class]] ? entry[@"pubky"] : @"";
          NSString *entryStoreKey = [entry[@"storeKey"] isKindOfClass:[NSString class]] ? entry[@"storeKey"] : @"";
          if ([entryPubky isEqualToString:canonical] ||
              [entryStoreKey isEqualToString:pubky] ||
              [entryStoreKey isEqualToString:canonical] ||
              [entryStoreKey isEqualToString:prefixed]) {
            continue;
          }
          [filtered addObject:entry];
        }
        updated[@"identities"] = filtered;
        NSData *updatedData = [NSJSONSerialization dataWithJSONObject:updated options:0 error:nil];
        if (updatedData) {
          [updatedData writeToURL:url
                          options:NSDataWritingAtomic | NSDataWritingFileProtectionCompleteUntilFirstUserAuthentication
                            error:nil];
        }
        if (@available(iOS 17.0, *)) {
          [self syncIdentities:updated group:group];
        }
      }
    }
    DeleteCeremonyKeysForPubky(canonical, rpIdsToDelete);
    resolve(@YES);
  });
}

RCT_EXPORT_METHOD(clearPasskeyState:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
{
  dispatch_async(_stateQueue, ^{
    NSString *group = AppGroup();
    if (!group) {
      DeleteAllCeremonyKeys();
      resolve(@NO);
      return;
    }
    // Remove per-identity registered rpIds and ceremony keys; keep passkey.seenNonces replay denylist intact.
    NSUserDefaults *defaults = [[NSUserDefaults alloc] initWithSuiteName:group];
    [defaults removeObjectForKey:kRegisteredRpIdsKey];
    DeleteAllCeremonyKeys();

    NSURL *container = [[NSFileManager defaultManager] containerURLForSecurityApplicationGroupIdentifier:group];
    NSURL *url = container ? [container URLByAppendingPathComponent:kSnapshotFileName] : nil;
    if (url && [[NSFileManager defaultManager] fileExistsAtPath:url.path]) {
      NSData *data = [NSData dataWithContentsOfURL:url];
      id parsed = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
      if ([parsed isKindOfClass:[NSDictionary class]]) {
        NSMutableDictionary *updated = [(NSDictionary *)parsed mutableCopy];
        updated[@"identities"] = @[];
        NSData *updatedData = [NSJSONSerialization dataWithJSONObject:updated options:0 error:nil];
        if (updatedData) {
          [updatedData writeToURL:url
                          options:NSDataWritingAtomic | NSDataWritingFileProtectionCompleteUntilFirstUserAuthentication
                            error:nil];
        }
      } else {
        [[NSFileManager defaultManager] removeItemAtURL:url error:nil];
      }
    }
    if (@available(iOS 17.0, *)) {
      self->_syncGeneration += 1;
      NSUInteger generation = self->_syncGeneration;
      NSUInteger epoch = self->_syncEpoch;
      self->_identityStoreSynced = NO;
      self->_identityStoreSyncInFlight = YES;
      self->_inFlightSyncEpoch = epoch;
      [[ASCredentialIdentityStore sharedStore] replaceCredentialIdentityEntries:@[]
                                                                    completion:^(BOOL success, NSError *error) {
        if (!success) {
          NSLog(@"[PubkyPasskey] Identity store clear failed: %@", error);
        }
        [self finishIdentityStoreSyncForGeneration:generation epoch:epoch success:success];
      }];
    }
    resolve(@YES);
  });
}

@end
