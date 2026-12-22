# Add project specific ProGuard rules here.
# By default, the flags in this file are appended to flags specified
# in /usr/local/Cellar/android-sdk/24.3.3/tools/proguard/proguard-android.txt
# You can edit the include path and order by changing the proguardFiles
# directive in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# Add any project specific keep options here:
-keep class com.wavejammobile.** { *; }
-keepclasseswithmembers class * {
    @com.facebook.react.bridge.ReactMethod <methods>;
}
-keepclasseswithmembers class * {
    native <methods>;
}
-keep class org.webrtc.** { *; }
-keep class com.google.zxing.** { *; }
-dontwarn org.webrtc.**
-dontwarn com.google.zxing.**
-dontwarn okhttp3.**
-dontwarn okio.**
-dontwarn javax.annotation.**
-dontwarn org.codehaus.mojo.animal_sniffer.IgnoreJRERequirement
