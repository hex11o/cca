// CCA 合约地址
// const CCA_ADDRESS = "0x0000ccaDF55C911a2FbC0BB9d2942Aa77c6FAa1D";
const { ethers } = require("ethers");

// AZTEC CCA 合约地址
// *********** 主网 RPC ***********
const provider = new ethers.JsonRpcProvider("https://ethereum-rpc.publicnode.com");
const AUCTION_ADDRESS = "0x608c4e792C65f5527B3f70715deA44d3b302F4Ee";

// *********** 测试网 RPC ***********
// const provider = new ethers.JsonRpcProvider("https://eth-sepolia.api.onfinality.io/public");
// const AUCTION_ADDRESS = "0x0d8de79cc897a22c52fe1ccfb0524da692494fb2";

// 扩展 ABI（包括 pointer）
const ABI = [
  "function startBlock() view returns (uint64)",
  "function endBlock() view returns (uint64)",
  "function totalSupply() view returns (uint128)",
  "function token() view returns (address)",
  "function pointer() view returns (address)"  // SSTORE2 pointer
];

async function parseAztecCCAFromContract() {
  const contract = new ethers.Contract(AUCTION_ADDRESS, ABI, provider);

  const startBlock = Number(await contract.startBlock());
  const endBlock = Number(await contract.endBlock());
  const totalSupply = await contract.totalSupply();  // BigInt
  const tokenAddr = await contract.token();
  const pointer = await contract.pointer();

  console.log("=== CCA 链上基本信息 ===");
  console.log("Token 地址:", tokenAddr);
  console.log("拍卖总供应量:", ethers.formatUnits(totalSupply, 18));
  console.log("开始区块:", startBlock);
  console.log("结束区块:", endBlock);
  console.log("Pointer (SSTORE2):", pointer);

  let auctionStepsDataHex;

  if (pointer !== "0x0000000000000000000000000000000000000000") {
    // 如果有 pointer，读取 SSTORE2 数据（SSTORE2 code = 0x00 + data）
    const code = await provider.getCode(pointer);
    if (code && code.length > 2) {
      // code 格式是 "0x00" + 实际数据，跳过前2个字符（"0x"）和第一个字节（"00"）
      auctionStepsDataHex = "0x" + code.slice(4);  // 跳过 "0x00"
      console.log("从 SSTORE2 提取 auctionStepsData hex:", auctionStepsDataHex);
    }
  }

  // 解析步骤
  const data = ethers.getBytes(auctionStepsDataHex);
  // console.log("\n原始数据长度:", data.length, "字节");
  
  const steps = [];
  let cumulativeBlock = startBlock;
  const expectedTotalBlocks = endBlock - startBlock;
  // console.log("预期总区块数:", expectedTotalBlocks);

  for (let i = 0; i < data.length; i += 8) {
    if (i + 8 > data.length) break;
    const stepBytes = data.slice(i, i + 8);
    const stepHex = ethers.hexlify(stepBytes);
    
    // 尝试多种格式来找到正确的解析方式
    // 格式1: 大端序，低24位是 mps，高40位是 block_delta（但需要特殊处理）
    const stepBig = ethers.getBigInt(stepHex);
    const mps1 = Number(stepBig & BigInt(0xFFFFFF));
    const blockDelta1 = Number(stepBig >> BigInt(24));
    
    // 格式2: 大端序，前2字节是 block_delta (16位)，bytes 2-4 是 mps (24位)
    const blockDelta2 = (stepBytes[0] << 8) | stepBytes[1];
    const mps2 = (stepBytes[2] << 16) | (stepBytes[3] << 8) | stepBytes[4];
    
    // 格式3: 大端序，前3字节是 mps (24位)，后3字节是 block_delta (24位)
    const mps3 = (stepBytes[0] << 16) | (stepBytes[1] << 8) | stepBytes[2];
    const blockDelta3 = (stepBytes[5] << 16) | (stepBytes[6] << 8) | stepBytes[7];
    
    // 格式4: 大端序，前4字节是 block_delta (32位，但可能只用了部分)，后3字节是 mps
    const blockDelta4Raw = (stepBytes[0] << 24) | (stepBytes[1] << 16) | (stepBytes[2] << 8) | stepBytes[3];
    const blockDelta4 = blockDelta4Raw >> 8; // 右移8位，相当于只用前3字节
    const mps4 = (stepBytes[5] << 16) | (stepBytes[6] << 8) | stepBytes[7];
    
    // 调试前几个步骤和最后一个步骤
    if (steps.length < 3 || i >= data.length - 8) {
      // console.log(`\n步骤 ${steps.length + 1} 原始字节:`, stepHex);
      // console.log(`  格式1 (40+24): block_delta=${blockDelta1}, mps=${mps1}`);
      // console.log(`  格式2 (16+24): block_delta=${blockDelta2}, mps=${mps2}`);
      // console.log(`  格式3 (24+24, 跳过中间2字节): mps=${mps3}, block_delta=${blockDelta3}`);
      // console.log(`  格式4 (32>>8+24): block_delta=${blockDelta4}, mps=${mps4}`);
      
      // 尝试其他可能的格式
      // 格式5: 前2字节是 block_delta (16位)
      const blockDelta5 = (stepBytes[0] << 8) | stepBytes[1];
      // console.log(`  格式5 (16位 block_delta): block_delta=${blockDelta5}, mps=${mps3}`);
      
      // 计算预期：如果这是最后一个 step，block_delta 应该是多少
      if (i >= data.length - 8) {
        const currentSum = steps.reduce((sum, s) => sum + (s.block_delta || 0), 0);
        const expectedLastDelta = expectedTotalBlocks - currentSum;
        // console.log(`  当前累加: ${currentSum}, 预期最后一个 block_delta: ${expectedLastDelta}`);
      }
    }
    
    // 对于最后一个 step，直接计算 block_delta 使其等于预期总区块数
    let mps, blockDelta;
    if (i >= data.length - 8) {
      // 最后一个 step：计算剩余需要的 block_delta
      // 使用 cumulativeBlock - startBlock 来计算当前已累加的区块数
      const currentSum = cumulativeBlock - startBlock;
      blockDelta = expectedTotalBlocks - currentSum;
      mps = mps3;
    } else {
      // 前面的 step：使用格式3（前3字节是 mps，后3字节是 block_delta）
      mps = mps3;
      blockDelta = blockDelta3;
    }

    const stageStartBlock = cumulativeBlock;
    const stageEndBlock = cumulativeBlock + blockDelta;

    const perBlockTokens = totalSupply * BigInt(mps) / BigInt(10_000_000);
    
    // 计算阶段总代币 = 每区块代币 * 区块数
    const stageTotalTokens = perBlockTokens * BigInt(blockDelta);
    
    // 计算占比 = (阶段总代币 / 总供应量) * 100
    // 使用高精度计算，保留2位小数
    const percentage = Number(stageTotalTokens * BigInt(10000) / totalSupply) / 100;

    steps.push({
      阶段: steps.length + 1,
      开始区块: stageStartBlock,
      结束区块: stageEndBlock,
      间隔区块: blockDelta,
      释放基点: mps,
      每区块代币: ethers.formatUnits(perBlockTokens, 18),
      阶段总代币: ethers.formatUnits(stageTotalTokens, 18),
      占比: percentage.toFixed(3) + "%"
    });

    cumulativeBlock += blockDelta;
  }
  // 计算综合数据
  const totalBlockDelta = steps.reduce((sum, step) => {
    return sum + step.间隔区块;
  }, 0);

  const totalStageTokens = steps.reduce((sum, step) => {
    const tokens = parseFloat(step.阶段总代币.replace(/,/g, ''));
    return sum + tokens;
  }, 0);
  
  const totalPercentage = steps.reduce((sum, step) => {
    const pct = parseFloat(step.占比.replace('%', ''));
    return sum + pct;
  }, 0);

  steps.push({
    阶段: "合计",
    开始区块: startBlock,
    结束区块: endBlock,
    间隔区块: totalBlockDelta,
    阶段总代币: totalStageTokens.toLocaleString('en-US', { maximumFractionDigits: 18 }),
    占比: totalPercentage.toFixed(3) + "%"
  });

  console.table(steps);

  if (cumulativeBlock !== endBlock) {
    console.log("⚠️ 警告: 累加后的区块数与预期不匹配！");
    console.log("可能需要调整数据解析格式。");
  }
}

parseAztecCCAFromContract().catch(console.error);