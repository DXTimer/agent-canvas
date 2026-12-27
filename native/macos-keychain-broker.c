#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

static CFStringRef utf8_string(const uint8_t *value) {
  if (value == NULL) return NULL;
  return CFStringCreateWithCString(kCFAllocatorDefault, (const char *)value,
                                   kCFStringEncodingUTF8);
}

static void secure_zero(void *value, size_t length) {
  volatile uint8_t *bytes = (volatile uint8_t *)value;
  while (length-- > 0) *bytes++ = 0;
}

static void write_error(OSStatus status, uint8_t *error, uint64_t error_cap) {
  if (error == NULL || error_cap == 0) return;
  error[0] = '\0';
  CFStringRef message = SecCopyErrorMessageString(status, NULL);
  if (message != NULL) {
    CFStringGetCString(message, (char *)error, (CFIndex)error_cap,
                       kCFStringEncodingUTF8);
    CFRelease(message);
  } else {
    snprintf((char *)error, (size_t)error_cap, "Keychain status %d", (int)status);
  }
}

static CFMutableDictionaryRef base_query(const uint8_t *service,
                                         const uint8_t *account) {
  CFStringRef service_value = utf8_string(service);
  CFStringRef account_value = utf8_string(account);
  if (service_value == NULL || account_value == NULL) {
    if (service_value != NULL) CFRelease(service_value);
    if (account_value != NULL) CFRelease(account_value);
    return NULL;
  }
  CFMutableDictionaryRef query = CFDictionaryCreateMutable(
      kCFAllocatorDefault, 0, &kCFTypeDictionaryKeyCallBacks,
      &kCFTypeDictionaryValueCallBacks);
  CFDictionarySetValue(query, kSecClass, kSecClassGenericPassword);
  CFDictionarySetValue(query, kSecAttrService, service_value);
  CFDictionarySetValue(query, kSecAttrAccount, account_value);
  CFRelease(service_value);
  CFRelease(account_value);
  return query;
}

int32_t ac_keychain_put(const uint8_t *service, const uint8_t *account,
                        const uint8_t *secret, uint64_t secret_length,
                        uint8_t *error, uint64_t error_cap) {
  CFMutableDictionaryRef query = base_query(service, account);
  if (query == NULL || secret == NULL) {
    if (query != NULL) CFRelease(query);
    write_error(errSecParam, error, error_cap);
    return errSecParam;
  }
  CFMutableDataRef data = CFDataCreateMutable(kCFAllocatorDefault,
                                              (CFIndex)secret_length);
  CFDataAppendBytes(data, secret, (CFIndex)secret_length);
  CFDictionarySetValue(query, kSecValueData, data);
  CFDictionarySetValue(query, kSecAttrAccessible,
                       kSecAttrAccessibleWhenUnlockedThisDeviceOnly);
  OSStatus status = SecItemAdd(query, NULL);
  if (status == errSecDuplicateItem) {
    CFDictionaryRemoveValue(query, kSecValueData);
    CFDictionaryRemoveValue(query, kSecAttrAccessible);
    CFMutableDictionaryRef update = CFDictionaryCreateMutable(
        kCFAllocatorDefault, 0, &kCFTypeDictionaryKeyCallBacks,
        &kCFTypeDictionaryValueCallBacks);
    CFDictionarySetValue(update, kSecValueData, data);
    CFDictionarySetValue(update, kSecAttrAccessible,
                         kSecAttrAccessibleWhenUnlockedThisDeviceOnly);
    status = SecItemUpdate(query, update);
    CFRelease(update);
  }
  if (status != errSecSuccess) write_error(status, error, error_cap);
  if (secret_length > 0)
    secure_zero(CFDataGetMutableBytePtr(data), (size_t)secret_length);
  CFRelease(data);
  CFRelease(query);
  return status;
}

int32_t ac_keychain_get(const uint8_t *service, const uint8_t *account,
                        uint8_t *output, uint64_t output_cap, uint8_t *error,
                        uint64_t error_cap) {
  CFMutableDictionaryRef query = base_query(service, account);
  if (query == NULL || output == NULL || output_cap == 0) {
    if (query != NULL) CFRelease(query);
    write_error(errSecParam, error, error_cap);
    return errSecParam;
  }
  CFDictionarySetValue(query, kSecReturnData, kCFBooleanTrue);
  CFDictionarySetValue(query, kSecMatchLimit, kSecMatchLimitOne);
  CFTypeRef result = NULL;
  OSStatus status = SecItemCopyMatching(query, &result);
  if (status == errSecSuccess && result != NULL &&
      CFGetTypeID(result) == CFDataGetTypeID()) {
    CFDataRef data = (CFDataRef)result;
    CFIndex length = CFDataGetLength(data);
    if ((uint64_t)length >= output_cap) {
      status = errSecBufferTooSmall;
    } else {
      memcpy(output, CFDataGetBytePtr(data), (size_t)length);
      output[length] = '\0';
    }
  }
  if (status != errSecSuccess) write_error(status, error, error_cap);
  if (result != NULL) CFRelease(result);
  CFRelease(query);
  return status;
}

int32_t ac_keychain_delete(const uint8_t *service, const uint8_t *account,
                           uint8_t *error, uint64_t error_cap) {
  CFMutableDictionaryRef query = base_query(service, account);
  if (query == NULL) {
    write_error(errSecParam, error, error_cap);
    return errSecParam;
  }
  OSStatus status = SecItemDelete(query);
  if (status != errSecSuccess && status != errSecItemNotFound)
    write_error(status, error, error_cap);
  CFRelease(query);
  return status == errSecItemNotFound ? errSecSuccess : status;
}
