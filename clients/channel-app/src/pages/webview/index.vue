<template>
  <view class="website-page">
    <web-view v-if="websiteUrl" :src="websiteUrl" />
  </view>
</template>

<script setup>
import { ref } from "vue";
import { onLoad } from "@dcloudio/uni-app";
import { showToast } from "../../runtime/index.js";

const websiteUrl = ref("");

onLoad((query = {}) => {
  const rawUrl = String(query.url || "").trim();
  let url = rawUrl;
  try {
    if (/^https%3A/i.test(rawUrl)) url = decodeURIComponent(rawUrl);
  } catch {}
  if (!/^https:\/\/[^\s]+$/i.test(url)) {
    showToast("官网地址无效或未使用 HTTPS");
    setTimeout(() => uni.navigateBack(), 300);
    return;
  }
  websiteUrl.value = url;
});
</script>

<style scoped>
.website-page { width: 100%; height: 100%; background: #fff; }
</style>
