#import <React/RCTBridgeModule.h>
#import <Security/Security.h>

static NSString *const kSharedService = @"pubky.shared.v1";
// The signer IDs each Bitkit shares for Ring's pubkys, as "<source app>:<pubky>". Every Bitkit account under kSharedService is a pubky made in Bitkit.
static NSString *const kSignerService = @"pubky.signer.v1";
// The App ID at the Dispatch, in hex, and the client ID of each Bitkit that uses a pubky of Ring's, as "<App ID>:<client ID>". Same accounts.
static NSString *const kAppService = @"pubky.paykit-app.v1";
static NSString *const kSharedAccessGroupSuffix = @"pubky.shared";
static NSString *const kOwnSourceApp = @"app.pubkyring";
static NSString *const kErrorDomain = @"shared_pubky";

static NSArray<NSString *> *ExternalSourceApps(void)
{
  return @[@"to.bitkit", @"to.bitkit.tnet", @"to.bitkit.dev"];
}

// "<team prefix>pubky.shared". The prefix comes from Info.plist (AppIdentifierPrefix = $(AppIdentifierPrefix))
// so the group follows whichever team signs the build (ios/Config/Signing.xcconfig).
static NSString *SharedAccessGroup(void)
{
  static NSString *group;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    NSString *prefix = [[NSBundle mainBundle] objectForInfoDictionaryKey:@"AppIdentifierPrefix"] ?: @"";
    group = [prefix stringByAppendingString:kSharedAccessGroupSuffix];
  });
  return group;
}

static NSMutableDictionary *SharedQuery(NSString *account)
{
  NSMutableDictionary *query = [@{
    (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
    (__bridge id)kSecAttrService: kSharedService,
    (__bridge id)kSecAttrAccessGroup: SharedAccessGroup(),
    (__bridge id)kSecAttrSynchronizable: @NO,
  } mutableCopy];
  if (account) {
    query[(__bridge id)kSecAttrAccount] = account;
  }
  return query;
}

static NSString *OwnAccount(NSString *pubky)
{
  return [NSString stringWithFormat:@"%@:%@", kOwnSourceApp, pubky];
}

static NSArray<NSString *> *CopyAccounts(OSStatus *status)
{
  NSMutableDictionary *query = SharedQuery(nil);
  query[(__bridge id)kSecReturnAttributes] = @YES;
  query[(__bridge id)kSecMatchLimit] = (__bridge id)kSecMatchLimitAll;

  CFTypeRef result = NULL;
  *status = SecItemCopyMatching((__bridge CFDictionaryRef)query, &result);
  if (*status != errSecSuccess) {
    return @[];
  }

  NSMutableArray<NSString *> *accounts = [NSMutableArray array];
  for (NSDictionary *item in (__bridge_transfer NSArray *)result) {
    NSString *account = item[(__bridge id)kSecAttrAccount];
    if (account) {
      [accounts addObject:account];
    }
  }
  return accounts;
}

// What the Bitkit apps on this phone share for the pubky under their service. `failure` is why one can't be read.
static NSArray<NSString *> *BitkitValues(NSString *service, NSString *pubky, OSStatus *failure)
{
  *failure = errSecSuccess;
  NSMutableArray<NSString *> *values = [NSMutableArray array];
  for (NSString *sourceApp in ExternalSourceApps()) {
    NSMutableDictionary *query = SharedQuery([NSString stringWithFormat:@"%@:%@", sourceApp, pubky]);
    query[(__bridge id)kSecAttrService] = service;
    query[(__bridge id)kSecReturnData] = @YES;
    query[(__bridge id)kSecMatchLimit] = (__bridge id)kSecMatchLimitOne;

    CFTypeRef result = NULL;
    OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)query, &result);
    // One Bitkit that can't be read doesn't hide the others.
    if (status != errSecSuccess) {
      if (status != errSecItemNotFound) {
        *failure = status;
      }
      continue;
    }
    NSData *data = (__bridge_transfer NSData *)result;
    NSString *value = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
    if (value) {
      [values addObject:value];
    }
  }
  return values;
}

static void RejectStatus(RCTPromiseRejectBlock reject, OSStatus status)
{
  reject(kErrorDomain, [NSString stringWithFormat:@"Keychain error %d", (int)status], nil);
}

@interface SharedPubky : NSObject <RCTBridgeModule>
@end

@implementation SharedPubky

RCT_EXPORT_MODULE();

+ (BOOL)requiresMainQueueSetup
{
  return NO;
}

RCT_EXPORT_METHOD(listExternal:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
{
  OSStatus status = errSecSuccess;
  NSArray<NSString *> *accounts = CopyAccounts(&status);
  if (status != errSecSuccess && status != errSecItemNotFound) {
    RejectStatus(reject, status);
    return;
  }

  NSMutableArray<NSDictionary *> *records = [NSMutableArray array];
  for (NSString *account in accounts) {
    for (NSString *sourceApp in ExternalSourceApps()) {
      NSString *prefix = [sourceApp stringByAppendingString:@":"];
      if ([account hasPrefix:prefix]) {
        [records addObject:@{@"pubky": [account substringFromIndex:prefix.length], @"sourceApp": sourceApp}];
        break;
      }
    }
  }
  resolve(records);
}

RCT_EXPORT_METHOD(getExternalSecret:(NSString *)pubky
                  sourceApp:(NSString *)sourceApp
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
{
  NSMutableDictionary *query = SharedQuery([NSString stringWithFormat:@"%@:%@", sourceApp, pubky]);
  query[(__bridge id)kSecReturnData] = @YES;
  query[(__bridge id)kSecMatchLimit] = (__bridge id)kSecMatchLimitOne;

  CFTypeRef result = NULL;
  OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)query, &result);
  if (status == errSecItemNotFound) {
    resolve(@"");
    return;
  }
  if (status != errSecSuccess) {
    RejectStatus(reject, status);
    return;
  }

  NSData *data = (__bridge_transfer NSData *)result;
  resolve([[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] ?: @"");
}

RCT_EXPORT_METHOD(getBitkitSignerIds:(NSString *)pubky
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
{
  OSStatus failure;
  NSArray<NSString *> *signerIds = BitkitValues(kSignerService, pubky, &failure);
  if (!signerIds.count && failure != errSecSuccess) {
    RejectStatus(reject, failure);
    return;
  }
  resolve(signerIds);
}

RCT_EXPORT_METHOD(getBitkitApps:(NSString *)pubky
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
{
  NSMutableArray<NSDictionary *> *apps = [NSMutableArray array];
  OSStatus failure;
  for (NSString *value in BitkitValues(kAppService, pubky, &failure)) {
    NSRange separator = [value rangeOfString:@":"];
    if (separator.location != NSNotFound) {
      [apps addObject:@{
        @"appId": [value substringToIndex:separator.location],
        @"clientId": [value substringFromIndex:NSMaxRange(separator)],
      }];
    }
  }
  resolve(apps);
}

RCT_EXPORT_METHOD(setOwned:(NSString *)pubky
                  secretKey:(NSString *)secretKey
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
{
  NSMutableDictionary *query = SharedQuery(OwnAccount(pubky));
  SecItemDelete((__bridge CFDictionaryRef)query);
  query[(__bridge id)kSecValueData] = [secretKey dataUsingEncoding:NSUTF8StringEncoding];
  query[(__bridge id)kSecAttrAccessible] = (__bridge id)kSecAttrAccessibleWhenUnlockedThisDeviceOnly;

  OSStatus status = SecItemAdd((__bridge CFDictionaryRef)query, NULL);
  if (status != errSecSuccess) {
    RejectStatus(reject, status);
    return;
  }
  resolve(nil);
}

RCT_EXPORT_METHOD(removeOwned:(NSString *)pubky
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
{
  OSStatus status = SecItemDelete((__bridge CFDictionaryRef)SharedQuery(OwnAccount(pubky)));
  if (status != errSecSuccess && status != errSecItemNotFound) {
    RejectStatus(reject, status);
    return;
  }
  resolve(nil);
}

RCT_EXPORT_METHOD(removeAllOwned:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
{
  OSStatus status = errSecSuccess;
  NSArray<NSString *> *accounts = CopyAccounts(&status);
  if (status != errSecSuccess && status != errSecItemNotFound) {
    RejectStatus(reject, status);
    return;
  }

  NSString *prefix = [kOwnSourceApp stringByAppendingString:@":"];
  OSStatus failure = errSecSuccess;
  for (NSString *account in accounts) {
    if ([account hasPrefix:prefix]) {
      OSStatus deleteStatus = SecItemDelete((__bridge CFDictionaryRef)SharedQuery(account));
      if (deleteStatus != errSecSuccess && deleteStatus != errSecItemNotFound) {
        failure = deleteStatus;
      }
    }
  }
  if (failure != errSecSuccess) {
    RejectStatus(reject, failure);
    return;
  }
  resolve(nil);
}

@end
